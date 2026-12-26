/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// A demo sign-in: the page asks for a name and a role, and the Worker trusts
// both. The
// Worker keeps it in a cookie it signs (HMAC-SHA256 with SESSION_SECRET), so
// that it can check every request without storing sessions. A real app puts
// its own sign-in here; the rest of the example only needs a session's id,
// display name and role.

import {type Session, SESSION_NAME_LENGTH} from '../shared/fields';
import {isRole} from '../shared/policy';

const COOKIE = 'session';
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, c => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    {hash: 'SHA-256', name: 'HMAC'},
    false,
    ['sign', 'verify'],
  );
}

/** A name as the session keeps it: one line, trimmed, at most 40 chars. */
export function sessionName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const name = value
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SESSION_NAME_LENGTH)
    // Not half of a surrogate pair.
    .replace(/[\uD800-\uDBFF]$/, '')
    // Cut after a space: the same name when read back (readSession).
    .trimEnd();
  return name === '' ? null : name;
}

/** The request's session, or null without a valid cookie. */
export async function readSession(
  request: Request,
  secret: string,
): Promise<Session | null> {
  const cookie = request.headers.get('Cookie') ?? '';
  const value = cookie
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(COOKIE + '='));
  if (value === undefined) {
    return null;
  }
  const [payload, signature] = value.slice(COOKIE.length + 1).split('.');
  const signatureBytes =
    signature === undefined ? null : fromBase64url(signature);
  if (payload === undefined || signatureBytes === null) {
    return null;
  }
  const valid = await crypto.subtle.verify(
    'HMAC',
    await key(secret),
    signatureBytes,
    encoder.encode(payload),
  );
  const payloadBytes = fromBase64url(payload);
  if (!valid || payloadBytes === null) {
    return null;
  }
  try {
    const {id, name, role, expires} = JSON.parse(
      new TextDecoder().decode(payloadBytes),
    );
    // Signed by this Worker, so as sessionName made it. A cookie kept past
    // its expiry is refused; a copy works until then (signing out only
    // clears the browser's).
    return typeof id === 'string' &&
      typeof name === 'string' &&
      isRole(role) &&
      typeof expires === 'number' &&
      expires > Date.now()
      ? {id, name, role}
      : null;
  } catch {
    return null;
  }
}

/** A Set-Cookie header value that signs `session` in. */
export async function sessionCookie(
  session: Session,
  secret: string,
  secure: boolean,
): Promise<string> {
  const payload = base64url(
    encoder.encode(
      JSON.stringify({
        expires: Date.now() + MAX_AGE_SECONDS * 1000,
        id: session.id,
        name: session.name,
        role: session.role,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      await key(secret),
      encoder.encode(payload),
    ),
  );
  return cookieHeader(
    `${payload}.${base64url(signature)}`,
    MAX_AGE_SECONDS,
    secure,
  );
}

/** A Set-Cookie header value that signs out. */
export function clearedSessionCookie(secure: boolean): string {
  return cookieHeader('', 0, secure);
}

function cookieHeader(value: string, maxAge: number, secure: boolean): string {
  return [
    `${COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    // Not sent on another site's requests (forms, WebSockets), which the
    // Worker's Origin check refuses too.
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
