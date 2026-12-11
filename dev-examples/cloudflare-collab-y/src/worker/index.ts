/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The Worker: the record list's API and the WebSocket route to each
// record's Durable Object. The page itself is served as static assets
// (wrangler.jsonc sends only /api/* here).
//
// Authentication and authorization belong here, before a request reaches a
// record's room: check the user's session (a cookie, or a token the page
// passes in the WebSocket URL's query, since browsers cannot set headers on
// a WebSocket) and whether they may open that record. This example lets
// anyone in.

import type {Request as WorkersRequest} from '@cloudflare/workers-types';

import {isRecordId} from '../shared/fields';
import {type Env} from './env';
import {isWebSocketUpgrade} from './upgrade';

export {RecordRoom} from './RecordRoom';

const RECORD_PATH = /^\/api\/records\/([^/]+)$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Another site's page can POST a form here, or open a WebSocket, without
    // a preflight, with the user's cookies: only this site's pages (and
    // clients that send no Origin) get through.
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) {
      return new Response('Forbidden', {status: 403});
    }
    if (url.pathname === '/api/records') {
      if (request.method === 'GET') {
        return listRecords(env, url.searchParams.get('q') ?? '');
      }
      if (request.method === 'POST') {
        const id = crypto.randomUUID();
        await room(env, id).create(id);
        return Response.json({id}, {status: 201});
      }
      return new Response('Method not allowed', {status: 405});
    }
    const match = RECORD_PATH.exec(url.pathname);
    if (match !== null && isRecordId(match[1])) {
      const stub = room(env, match[1]);
      if (!isWebSocketUpgrade(request)) {
        if (request.method !== 'GET') {
          return new Response('Method not allowed', {status: 405});
        }
        // Whether the record exists, for the page to say so before it
        // connects (the room refuses a connection to one that does not).
        return (await stub.exists())
          ? Response.json({id: match[1]})
          : new Response('No such record', {status: 404});
      }
      // The runtime's Request and Response are the DOM's, typed apart (see
      // cloudflare-workers.d.ts).
      return (await stub.fetch(
        request as unknown as WorkersRequest,
      )) as unknown as Response;
    }
    return new Response('Not found', {status: 404});
  },
};

function room(env: Env, id: string) {
  return env.RECORDS.get(env.RECORDS.idFromName(id));
}

/** The most recently changed records whose name or summary contains `q`. */
async function listRecords(env: Env, q: string): Promise<Response> {
  const pattern = '%' + q.toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%';
  const {results} = await env.DB.prepare(
    `SELECT id, name, summary, updated_at AS updatedAt FROM records
     WHERE search LIKE ?1 ESCAPE '\\'
     ORDER BY updated_at DESC LIMIT 100`,
  )
    .bind(pattern)
    .all();
  return Response.json(results);
}
