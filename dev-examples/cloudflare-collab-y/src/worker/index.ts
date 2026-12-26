/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The Worker: sign-in, the record list's API, and the WebSocket route to
// each record's Durable Object. The page itself is served as static assets
// (wrangler.jsonc sends only /api/* here).
//
// Every route but sign-in needs a session (src/worker/session.ts: the page
// asks for a name, and the Worker trusts it). This is also where an app
// checks whether the user may open a record: this example lets every
// signed-in user open every record.

import type {Request as WorkersRequest} from '@cloudflare/workers-types';

import {INDEX_TEXT_LENGTH, isRecordId, type Session} from '../shared/fields';
import {isRole, mayCreate, mayEditAny} from '../shared/policy';
import {CLOSE_CODES} from '../shared/protocol';
import {type Env} from './env';
import {SESSION_HEADER} from './RecordRoom';
import {
  clearedSessionCookie,
  readSession,
  sessionCookie,
  sessionName,
} from './session';
import {isWebSocketUpgrade} from './upgrade';

export {RecordRoom} from './RecordRoom';

const RECORD_PATH = /^\/api\/records\/([^/]+)(\/recovery)?$/;

/**
 * The largest recovery upload the Worker takes, in bytes: what the room can
 * parse (the JSON, the snapshot and a scratch document made from it) beside
 * its own document, well within a Durable Object's 128 MB of memory, and
 * below the 32 MiB its RPC call can carry.
 */
const MAX_RECOVERY_BYTES = 8 * 1024 * 1024;

/**
 * The longest search the list runs, in UTF-16 code units: the index holds
 * a record's name and summary on lines of their own, each no longer, and a
 * search has no line break.
 */
const MAX_QUERY_LENGTH = INDEX_TEXT_LENGTH;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Another site's page can POST a form here, or open a WebSocket, without
    // a preflight, with the user's cookies: only this site's pages (and
    // clients that send no Origin) get through.
    const origin = request.headers.get('Origin');
    // An upgrade is refused with a close code, which @y/websocket does not
    // retry (see closedWebSocket).
    const upgrade = isWebSocketUpgrade(request);
    if (origin !== null && origin !== url.origin) {
      return upgrade
        ? closedWebSocket(CLOSE_CODES.badMessage, 'Forbidden')
        : new Response('Forbidden', {status: 403});
    }
    if (!env.SESSION_SECRET) {
      // Sessions signed with no secret would be anyone's to forge.
      console.error('SESSION_SECRET is not set (see .dev.vars.example)');
      return upgrade
        ? closedWebSocket(CLOSE_CODES.badMessage, 'Server not configured')
        : new Response('Server not configured', {status: 500});
    }
    const secure = url.protocol === 'https:';
    if (url.pathname === '/api/session' && upgrade) {
      return closedWebSocket(CLOSE_CODES.notFound, 'Not a record');
    }
    if (url.pathname === '/api/session') {
      return handleSession(request, env, secure);
    }
    const session = await readSession(request, env.SESSION_SECRET);
    if (session === null) {
      return upgrade
        ? closedWebSocket(CLOSE_CODES.signedOut, 'Sign in again')
        : new Response('Sign in first', {status: 401});
    }
    if (url.pathname === '/api/records' && upgrade) {
      return closedWebSocket(CLOSE_CODES.notFound, 'No such record');
    }
    if (url.pathname === '/api/records') {
      if (request.method === 'GET') {
        // Spaced as the index is (see indexText).
        const q = (url.searchParams.get('q') ?? '').replace(/\s+/g, ' ').trim();
        return q.length > MAX_QUERY_LENGTH
          ? Response.json([])
          : listRecords(env, q);
      }
      if (request.method === 'POST') {
        if (!mayCreate(session.role)) {
          return new Response('Only an editor creates records', {status: 403});
        }
        const id = crypto.randomUUID();
        await room(env, id).create(id);
        return Response.json({id}, {status: 201});
      }
      return new Response('Method not allowed', {status: 405});
    }
    const match = RECORD_PATH.exec(url.pathname);
    if (match !== null && isRecordId(match[1])) {
      const stub = room(env, match[1]);
      if (match[2] !== undefined) {
        if (upgrade) {
          return closedWebSocket(CLOSE_CODES.notFound, 'No such record');
        }
        return handleRecovery(request, stub, session);
      }
      if (!upgrade) {
        if (request.method !== 'GET') {
          return new Response('Method not allowed', {status: 405});
        }
        // Whether the record exists, for the page to say so before it
        // connects (the room refuses a connection to one that does not).
        return (await stub.exists())
          ? Response.json({id: match[1]})
          : new Response('No such record', {status: 404});
      }
      // The session goes to the room in a header only the Worker sets: the
      // room names the socket's presence after it.
      const headers = new Headers(request.headers);
      headers.set(SESSION_HEADER, encodeURIComponent(JSON.stringify(session)));
      // The runtime's Request and Response are the DOM's, typed apart (see
      // cloudflare-workers.d.ts).
      return (await stub.fetch(
        new Request(request, {headers}) as unknown as WorkersRequest,
      )) as unknown as Response;
    }
    return upgrade
      ? closedWebSocket(CLOSE_CODES.notFound, 'No such record')
      : new Response('Not found', {status: 404});
  },
};

/**
 * The request's body, or null past `max` bytes, read no further: a body
 * need not come with a Content-Length.
 */
async function readCapped(
  request: Request,
  max: number,
): Promise<ArrayBuffer | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

async function handleSession(
  request: Request,
  env: Env,
  secure: boolean,
): Promise<Response> {
  if (request.method === 'GET') {
    const session = await readSession(request, env.SESSION_SECRET);
    return session === null
      ? new Response('Not signed in', {status: 401})
      : Response.json(session);
  }
  if (request.method === 'POST') {
    let session: Session | null = null;
    // A name, a role and little else: anyone can post here.
    const body = await readCapped(request, 4096);
    try {
      const {name, role} = JSON.parse(
        new TextDecoder().decode(body ?? undefined),
      ) as {name?: unknown; role?: unknown};
      const checked = sessionName(name);
      if (checked !== null && isRole(role)) {
        session = {id: crypto.randomUUID(), name: checked, role};
      }
    } catch {
      // Not JSON, or too long.
    }
    if (session === null) {
      return new Response('A name and a role are required', {status: 400});
    }
    return Response.json(session, {
      headers: {
        'Set-Cookie': await sessionCookie(session, env.SESSION_SECRET, secure),
      },
    });
  }
  if (request.method === 'DELETE') {
    return new Response(null, {
      headers: {'Set-Cookie': clearedSessionCookie(secure)},
      status: 204,
    });
  }
  return new Response('Method not allowed', {status: 405});
}

async function handleRecovery(
  request: Request,
  stub: ReturnType<typeof room>,
  session: Session,
): Promise<Response> {
  if (request.method === 'GET') {
    const entry = new URL(request.url).searchParams.get('entry');
    if (entry === null) {
      return Response.json(await stub.listRecovery());
    }
    const fields = await stub.readRecovery(entry);
    return fields === null
      ? new Response('No such recovery record', {status: 404})
      : Response.json(fields);
  }
  if (request.method === 'POST') {
    if (!mayEditAny(session.role)) {
      return new Response('A viewer has no edits', {status: 403});
    }
    // A page tries again until it is let in: not as whoever signed in since.
    if (new URL(request.url).searchParams.get('author') !== session.name) {
      return new Response('Signed in as someone else', {status: 401});
    }
    const length = request.headers.get('Content-Length');
    if (length !== null && !(Number(length) <= MAX_RECOVERY_BYTES)) {
      return new Response('Too large', {status: 413});
    }
    // As bytes: the room parses them. An RPC call carries the bytes as they
    // are, where a parsed object's strings can take twice the room.
    const body = await readCapped(request, MAX_RECOVERY_BYTES);
    if (body === null) {
      return new Response('Too large', {status: 413});
    }
    const result = await stub.storeRecovery(body, session);
    if ('acknowledgement' in result) {
      return Response.json(result.acknowledgement);
    }
    return result.error === 'full'
      ? new Response('No room for more recovery records', {status: 507})
      : result.error === 'collision'
        ? new Response('Another record has its id', {status: 409})
        : new Response('Not a recovery record', {status: 400});
  }
  return new Response('Method not allowed', {status: 405});
}

/**
 * A WebSocket closed at once with `code`: a page sees the code, where a
 * refused upgrade is a failed connection that @y/websocket retries forever.
 */
function closedWebSocket(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  // The runtime's Response takes a webSocket (see runtime-globals.d.ts).
  return new Response(null, {status: 101, webSocket: pair[0]} as ResponseInit);
}

function room(env: Env, id: string) {
  return env.RECORDS.get(env.RECORDS.idFromName(id));
}

/** The most recently changed records whose name or summary contains `q`. */
async function listRecords(env: Env, q: string): Promise<Response> {
  // instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes.
  const {results} = await env.DB.prepare(
    `SELECT id, name, summary, updated_at AS updatedAt FROM records
     WHERE instr(search, ?1) > 0
     ORDER BY updated_at DESC LIMIT 100`,
  )
    .bind(q.toLowerCase())
    .all();
  return Response.json(results);
}
