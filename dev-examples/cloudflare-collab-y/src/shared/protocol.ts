/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// What the page and a record's room say to each other beyond the
// y-websocket protocol (sync and awareness messages).

/**
 * A message the room sends right after a socket's first sync step: the
 * room's generation (getYGeneration on @lexical/y/server), as a varstring.
 * The page adopts it once it has synced, and presents it in its handshake
 * when it connects again.
 */
export const MESSAGE_GENERATION = 100;

/**
 * A message the room sends with it: the session the socket belongs to
 * (Session, as JSON in a varstring). A page that reconnects can do so as
 * someone else, or with another role, if the user signed in again in another
 * tab: its fields follow what the room lets it change.
 */
export const MESSAGE_SESSION = 101;

/**
 * A message the room sends before it closes a socket with 4422: which edit
 * it refused, so that the page can keep its others (see
 * src/client/refused.ts). The root of the field that broke a rule as a
 * varstring (empty: the whole update is refused, not one field's part), then
 * the Yjs ids of the items the update inserted, and of those it deleted,
 * each as an encodeIdSet in a varUint8Array.
 */
export const MESSAGE_REFUSED = 102;

/**
 * Close codes the room ends a session with. @y/websocket does not reconnect
 * after a code in 4400-4499 (it emits `closed` instead).
 */
export const CLOSE_CODES = {
  /** No usable handshake, or a message the room cannot use. */
  badMessage: 4400,

  /**
   * Another session's live socket holds the page's presence client id, or
   * took it from this half-open one: the page connects again, with a new
   * one.
   */
  clientInUse: 4403,

  /** The record was never created. */
  notFound: 4404,

  /** This page's release cannot read the room: reload the page. */
  refuseLayout: 4426,

  /**
   * The room refused an edit, for the reason it gives (see policy.ts): the
   * page opens the record again, and puts its other edits back
   * (MESSAGE_REFUSED).
   */
  refusedEdit: 4422,

  /** The session ended (signed out, expired): sign in again, reconnect. */
  signedOut: 4401,
  /**
   * The room's generation is not the one the page's document was made
   * against (the room was migrated): the page hands its edits off as a
   * recovery record, then opens the record again in a new document.
   */
  stale: 4409,
} as const;

/** What the page uploads when it hands edits off (POST .../recovery). */
export interface RecoveryUpload {
  /** The page's replica id (random, one per opened record). */
  readonly replica: string;
  /** The generation the page's document was made against. */
  readonly generation: string | null;
  /** The layouts the page's release reads (its handshake's). */
  readonly layouts: readonly [number, number];
  /** The version of the page's node classes (its SCHEMA_VERSION). */
  readonly schemaVersion: number;
  /** The page's whole document, a Yjs update, base64. */
  readonly snapshot: string;
  /** The Yjs client ids the page wrote under. */
  readonly clients: readonly number[];
  /** Each field as the editor showed it. */
  readonly fields: readonly {
    readonly root: string;
    readonly json: unknown;
    readonly text: string;
    readonly differs: boolean;
  }[];
}

/** A stored recovery record, as the record page lists it. */
export interface RecoveryEntry {
  readonly id: string;
  /** `handoff` (a page's edits) or `pending` (held back by a migration). */
  readonly kind: string;
  readonly author: string | null;
  /** Milliseconds since the epoch. */
  readonly receivedAt: number;
  /** Each field's text as the page showed it (a handoff). */
  readonly fields: readonly {
    readonly root: string;
    readonly text: string;
    /** Whether `text` is only the start: GET .../recovery?entry=<id>. */
    readonly cut: boolean;
  }[];
}
