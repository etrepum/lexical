/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// One record's room: a Durable Object that relays the record's Yjs 14
// (`@y/y`) updates between its WebSockets, in the y-websocket wire protocol
// that `@y/websocket` speaks, and stores the document in its own SQLite
// database.
//
// - Hibernation: the sockets are accepted with `ctx.acceptWebSocket`, so the
//   object can be evicted from memory while they stay open. A wake reads
//   only the room's id and flags; the document is loaded when a connection,
//   a sync message or the alarm needs it. Nothing here starts a timer
//   (which would keep the room awake): y-protocols' Awareness class does,
//   so presence is relayed without one (see the awareness section below).
// - Storage: every client update is appended to the `updates` table as it
//   arrives, before anything is sent on (a Durable Object holds its
//   outgoing messages until its writes are durable). Once the log is long,
//   or the last client leaves, it is compacted: the whole document is
//   written to `snapshot`, in chunks below the row size limit, and the log
//   is cleared, in one transaction.
// - Seeding: a record's fields are written here when the Worker creates it
//   (`create`), with `seedYState`, so clients that open a new record at the
//   same time never each write their own initial content (see "Initial
//   content must be the same on every client" in the @lexical/y docs). A
//   room that was never created refuses connections.
// - Index: within a few seconds of a change, an alarm reads the fields with
//   `readYState` and writes the record's name and summary (the start of its
//   description) to D1, which the list page searches.
//
// This room checks no handshake and migrates no stored document: a document
// stored at a layout below the floor of a later @lexical/y release opens
// read only (`layout-older`) until a server migrates it. It authenticates
// no one either: see the README for what a production server adds.

import type {
  DurableObjectState,
  Request as WorkersRequest,
  Response as WorkersResponse,
  SqlStorage,
  WebSocket,
} from '@cloudflare/workers-types';

import {readYState, seedYState} from '@lexical/y/headless';
import {createYDoc, type YDoc} from '@lexical/y/server';
import * as syncProtocol from '@y/protocols/sync';
import {applyUpdate, encodeStateAsUpdate, mergeUpdates} from '@y/y';
import {DurableObject} from 'cloudflare:workers';
import {$createParagraphNode, $getRoot, type LexicalWarning} from 'lexical';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

import {
  type FieldDefinition,
  FIELDS,
  INDEX_TEXT_LENGTH,
  SCHEMA_VERSION,
  SUMMARY_FIELD,
} from '../shared/fields';
import {type Env} from './env';
import {isWebSocketUpgrade} from './upgrade';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;

/** The largest row written: 1 MiB, well below SQLite storage's limit. */
const CHUNK_BYTES = 1 << 20;
/** Compact once the log has this many updates... */
const COMPACT_ROWS = 500;
/** ...or this many bytes. */
const COMPACT_BYTES = 1 << 20;
/** How long after a change the index is written. */
const INDEX_DELAY_MS = 5000;
/** How long after a failed index write it is tried again. */
const INDEX_RETRY_MS = 60_000;

/** The room's tables, created with the record. */
const TABLES = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS snapshot (seq INTEGER PRIMARY KEY, data BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL);`;

/**
 * A failure of the room's own (loading or storing the document), taken as
 * passing: the socket is closed with 1011, and its client reconnects with
 * backoff and sends what the room lacks again. Any other error while
 * handling a message (one that cannot be decoded, an update Yjs refuses)
 * closes its sender with 4400, which @y/websocket does not reconnect after,
 * as it would send the same message again.
 */
class PassingFailure extends Error {}

/** y-protocols' outdatedTimeout: a state not renewed for this long is gone. */
const OUTDATED_MS = 30_000;

/** How many removed clients' clocks the room keeps in memory. */
const MAX_REMOVED_CLOCKS = 1000;

/** WebSocket's readyState while open. */
const WEB_SOCKET_OPEN = 1;

/** The origin of the updates clients send (see applyClientUpdate). */
const CLIENT = Symbol('client');

/** What each socket keeps across hibernation. */
interface Attachment {
  /**
   * The socket's awareness client, from the `client` parameter of its URL
   * (the page passes its awareness client id), or null without one.
   */
  readonly clientID: number | null;
  /** The clock the room last sent that client's entry with. */
  readonly clock: number;
  /** Whether the room sent that client's removal (its socket closed). */
  readonly left: boolean;
  /** When the socket connected (Date.now()). */
  readonly since: number;
}

/** An awareness entry: a client's state (JSON, `'null'` to remove it). */
interface AwarenessEntry {
  readonly clientID: number;
  readonly clock: number;
  readonly state: string;
}

function headlessConfig(field: FieldDefinition) {
  return {
    extensions: field.extensions,
    onWarn: (warning: LexicalWarning) =>
      console.warn(`[${field.root}] ${warning.message} (${warning.code})`),
    root: field.root,
    schemaVersion: SCHEMA_VERSION,
  };
}

function syncMessage(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

/** `text` on one line, cut to INDEX_TEXT_LENGTH, for the index. */
function indexText(text: string): string {
  return (
    text
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, INDEX_TEXT_LENGTH)
      // Not half of a surrogate pair.
      .replace(/[\uD800-\uDBFF]$/, '')
  );
}

export class RecordRoom extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** The document, once loaded (see getDoc). */
  private doc: YDoc | null = null;
  /** The record's id, stored when the Worker creates the record. */
  private recordId: string | null = null;
  private logRows = 0;
  private logBytes = 0;
  /** Whether the document changed since the index was last written. */
  private dirty = false;
  /** Counts the document's changes, to tell whether one came during a write. */
  private changes = 0;
  /** What applyClientUpdate's update integrated, sent on once stored. */
  private integrated: Uint8Array[] = [];
  private alarmSet = false;
  /** Whether alarm() is writing the index (see webSocketMessage). */
  private indexingInAlarm = false;
  /** The index write under way, if any (see index). */
  private indexing: Promise<void> = Promise.resolve();
  /**
   * The latest awareness entry the room sent of each connected client, for
   * a socket that connects. Kept in memory only, so it is empty after the
   * room hibernates, until the clients send theirs again (every 15 seconds).
   */
  private readonly presence = new Map<number, AwarenessEntry>();
  /**
   * The clock of each recently removed client's removal, oldest first: the
   * room's clocks can run ahead of the time (see receiveAwareness).
   */
  private readonly removedClocks = new Map<number, number>();
  /** When each present client last sent its state (Date.now()). */
  private readonly renewedAt = new Map<number, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  /** What the room needs on every wake: its id, flags and log size. */
  private async load(): Promise<void> {
    // An alarm set before the room was evicted is still pending.
    this.alarmSet = (await this.ctx.storage.getAlarm()) !== null;
    // A room that was never created has no tables, and gets none: a request
    // for an id that does not exist writes nothing.
    const created =
      this.sql
        .exec(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'`,
        )
        .toArray().length > 0;
    if (!created) {
      return;
    }
    const meta = new Map(
      this.sql
        .exec<{key: string; value: string}>('SELECT key, value FROM meta')
        .toArray()
        .map(row => [row.key, row.value]),
    );
    this.recordId = meta.get('id') ?? null;
    this.dirty = meta.has('dirty');
    const log = this.sql
      .exec<{rows: number; bytes: number | null}>(
        'SELECT COUNT(*) AS rows, SUM(length(data)) AS bytes FROM updates',
      )
      .one();
    this.logRows = log.rows;
    this.logBytes = log.bytes ?? 0;
    if (this.dirty && !this.alarmSet) {
      // An index write whose retries ran out: try again.
      this.scheduleAlarm();
    }
  }

  /** The document, loaded from the snapshot and the log on first use. */
  private getDoc(): YDoc {
    if (this.doc === null) {
      try {
        this.loadDoc();
      } catch (error) {
        throw new PassingFailure('Document not loaded', {cause: error});
      }
    }
    return this.doc!;
  }

  private loadDoc(): void {
    const chunks = this.sql
      .exec<{data: ArrayBuffer}>('SELECT data FROM snapshot ORDER BY seq')
      .toArray()
      .map(row => new Uint8Array(row.data));
    const updates = this.sql
      .exec<{data: ArrayBuffer}>('SELECT data FROM updates ORDER BY seq')
      .toArray()
      .map(row => new Uint8Array(row.data));
    const parts = chunks.length > 0 ? [concat(chunks), ...updates] : updates;
    // createYDoc(stored) rather than applying the stored state to an empty
    // document: it shows what the document that encoded the state showed,
    // a struct integrated across a clock gap included. It also turns
    // Yjs's format cleanup off, as on the clients: with it on, the room
    // would delete format items that the clients keep, and send those
    // deletions to everyone.
    this.attach(createYDoc(parts.length > 0 ? mergeUpdates(parts) : null));
  }

  private attach(doc: YDoc): void {
    doc.on('update', (update: Uint8Array, origin: unknown) =>
      this.onUpdate(update, origin),
    );
    this.doc = doc;
  }

  /**
   * Every change to the document. One a client sent is stored and sent on
   * by applyClientUpdate; one the room makes (a seed) is stored here.
   */
  private onUpdate(update: Uint8Array, origin: unknown): void {
    this.changes++;
    if (origin === CLIENT) {
      this.integrated.push(update);
      return;
    }
    this.setDirty(true);
    this.store(update);
    this.sendOn([update]);
  }

  /** Sends stored changes to every socket. */
  private sendOn(updates: readonly Uint8Array[]): void {
    for (const update of updates) {
      const message = syncMessage(encoder =>
        syncProtocol.writeUpdate(encoder, update),
      );
      for (const ws of this.ctx.getWebSockets()) {
        send(ws, message);
      }
    }
    this.scheduleAlarm();
  }

  /** Applies and stores an update a client sent (sync step 2 or update). */
  private applyClientUpdate(ws: WebSocket, update: Uint8Array): void {
    const doc = this.getDoc();
    const changes = this.changes;
    // Yjs merges held-back structs into the same pendingStructs object, but
    // replaces its update on every merge. It replaces pendingDs on every
    // update, so that is compared by content.
    const pendingUpdate = pendingStructsUpdate(doc);
    const pendingDs = doc.store.pendingDs;
    this.integrated = [];
    let refused = false;
    try {
      try {
        applyUpdate(doc, update, CLIENT);
      } catch (error) {
        refused = true;
        throw error;
      }
      // Stored as received, not as the update events give it: they have
      // only the part Yjs integrated, and a part that waits for an update
      // the room does not have yet must be stored too.
      if (this.changes !== changes) {
        // Dirty first: the flag is persisted, and a compaction that fails
        // after the update is stored leaves it set.
        this.setDirty(true);
        this.store(update);
      } else if (
        pendingStructsUpdate(doc) !== pendingUpdate ||
        !sameBytes(doc.store.pendingDs, pendingDs)
      ) {
        this.store(update);
      }
    } catch (error) {
      this.integrated = [];
      if (
        this.changes !== changes ||
        pendingStructsUpdate(doc) !== pendingUpdate ||
        !sameBytes(doc.store.pendingDs, pendingDs)
      ) {
        // Changed in memory but not stored, or stored but not sent on:
        // forget the document, so that it is loaded again from storage, and
        // close every other socket, so that every client syncs again
        // (sending what the room lacks).
        this.doc = null;
        doc.destroy();
        for (const socket of this.ctx.getWebSockets()) {
          if (socket !== ws) {
            try {
              socket.close(1011, 'Document reloaded');
            } catch {
              // Already closing.
            }
          }
        }
      }
      // The sender: for good if Yjs refused its update (webSocketMessage).
      throw refused
        ? error
        : new PassingFailure('Update not stored', {cause: error});
    }
    const integrated = this.integrated;
    this.integrated = [];
    if (integrated.length > 0) {
      // To the sender too: held-back structs this update let Yjs integrate
      // may be another client's.
      this.sendOn(integrated);
    }
    // The whole update goes back to its sender, which counts it as stored
    // (@y/websocket's sync status), the parts the room already had included.
    send(
      ws,
      syncMessage(encoder => syncProtocol.writeUpdate(encoder, update)),
    );
  }

  private store(update: Uint8Array): void {
    if (update.byteLength > CHUNK_BYTES) {
      // Too large for one row: store the whole document, in chunks, instead.
      this.compact();
      return;
    }
    this.sql.exec('INSERT INTO updates (data) VALUES (?)', copy(update));
    this.logRows++;
    this.logBytes += update.byteLength;
    if (this.logRows >= COMPACT_ROWS || this.logBytes >= COMPACT_BYTES) {
      this.compact();
    }
  }

  /** Replaces the log with a snapshot of the whole document. */
  private compact(): void {
    const state = encodeStateAsUpdate(this.getDoc());
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM snapshot');
      for (let i = 0; i * CHUNK_BYTES < state.byteLength; i++) {
        this.sql.exec(
          'INSERT INTO snapshot (seq, data) VALUES (?, ?)',
          i,
          copy(state.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)),
        );
      }
      this.sql.exec('DELETE FROM updates');
    });
    this.logRows = 0;
    this.logBytes = 0;
  }

  private scheduleAlarm(): void {
    if (!this.alarmSet) {
      this.alarmSet = true;
      this.ctx.storage
        .setAlarm(Date.now() + INDEX_DELAY_MS)
        .catch((error: unknown) => {
          console.error(`[${this.recordId}] alarm not set:`, error);
          this.alarmSet = false;
        });
    }
  }

  async alarm(): Promise<void> {
    this.alarmSet = false;
    if (this.dirty) {
      this.indexingInAlarm = true;
      try {
        await this.index();
      } catch (error) {
        // D1 unavailable: try again later, for as long as it takes.
        console.error(`[${this.recordId}] not indexed:`, error);
        if (this.alarmSet) {
          // A change during the write set a sooner one.
          return;
        }
        this.alarmSet = true;
        try {
          await this.ctx.storage.setAlarm(Date.now() + INDEX_RETRY_MS);
        } catch (setError) {
          // The runtime retries an alarm that throws.
          this.alarmSet = false;
          throw setError;
        }
        return;
      } finally {
        this.indexingInAlarm = false;
      }
    }
    if (!this.dirty && !this.alarmSet) {
      // load(), which runs before this alarm and does not see it, may have
      // set another: nothing is left for it to do.
      await this.ctx.storage.deleteAlarm();
    }
  }

  /**
   * Writes the record's name and summary to the D1 index, after any write
   * still under way (create's and an alarm's can overlap), so that an older
   * write never lands last.
   */
  private index(): Promise<void> {
    const write = this.indexing.then(() => this.writeIndex());
    this.indexing = write.catch(() => {});
    return write;
  }

  private async writeIndex(): Promise<void> {
    if (this.recordId === null) {
      return;
    }
    const changes = this.changes;
    const state = encodeStateAsUpdate(this.getDoc());
    // Null for a field this code cannot read (written by a newer schema,
    // say): the index keeps what it has for it.
    const text = (root: string): string | null => {
      const field = FIELDS.find(f => f.root === root);
      if (field === undefined) {
        return null;
      }
      try {
        return indexText(
          readYState(state, headlessConfig(field), () =>
            $getRoot().getTextContent(),
          ),
        );
      } catch (error) {
        console.warn(`[${root}] not indexed:`, error);
        return null;
      }
    };
    const name = text('name');
    const summary = text(SUMMARY_FIELD);
    // What the index has for a field that cannot be read, for search.
    const stored =
      name !== null && summary !== null
        ? {name, summary}
        : ((await this.env.DB.prepare(
            'SELECT name, summary FROM records WHERE id = ?',
          )
            .bind(this.recordId)
            .first<{name: string; summary: string}>()) ?? {
            name: '',
            summary: '',
          });
    // The flag stays set until a write succeeds, also if the room is
    // evicted during it.
    await this.env.DB.prepare(
      `INSERT INTO records (id, name, summary, search, updated_at)
       VALUES (?1, COALESCE(?2, ''), COALESCE(?3, ''), ?4, ?5)
       ON CONFLICT (id) DO UPDATE SET
         name = COALESCE(?2, name), summary = COALESCE(?3, summary),
         search = ?4, updated_at = excluded.updated_at`,
    )
      .bind(
        this.recordId,
        name,
        summary,
        `${name ?? stored.name}\n${summary ?? stored.summary}`.toLowerCase(),
        Date.now(),
      )
      .run();
    // A change made during the write is indexed by the next alarm.
    if (this.changes === changes) {
      this.setDirty(false);
    }
  }

  private setDirty(dirty: boolean): void {
    if (this.dirty !== dirty) {
      this.dirty = dirty;
      this.sql.exec(
        dirty
          ? `INSERT OR REPLACE INTO meta (key, value) VALUES ('dirty', '1')`
          : `DELETE FROM meta WHERE key = 'dirty'`,
      );
    }
  }

  /** Creates the record (RPC from the Worker): seeds and indexes it. */
  async create(id: string): Promise<void> {
    if (this.recordId !== null) {
      return;
    }
    // Every field is seeded before anything is stored: a field that throws
    // leaves no trace.
    const seeded = FIELDS.map(field =>
      seedYState(headlessConfig(field), () => {
        $getRoot().append($createParagraphNode());
      }),
    );
    // All or nothing: a room whose creation failed stores nothing.
    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(TABLES);
        this.attach(createYDoc());
        for (const state of seeded) {
          // Stored like any change the room makes (onUpdate).
          applyUpdate(this.doc!, state);
        }
        this.sql.exec(`INSERT INTO meta (key, value) VALUES ('id', ?)`, id);
      });
    } catch (error) {
      const doc = this.doc;
      this.doc = null;
      this.dirty = false;
      this.alarmSet = (await this.ctx.storage.getAlarm()) !== null;
      this.logRows = 0;
      this.logBytes = 0;
      if (doc !== null) {
        doc.destroy();
      }
      throw error;
    }
    this.recordId = id;
    try {
      await this.index();
    } catch (error) {
      // The record exists: the alarm the seed set writes the index.
      console.warn(`[${id}] not indexed yet:`, error);
    }
  }

  /** Whether the Worker created this record (RPC). */
  async exists(): Promise<boolean> {
    return this.recordId !== null;
  }

  /** A WebSocket upgrade, forwarded by the Worker. */
  async fetch(request: WorkersRequest): Promise<WorkersResponse> {
    if (!isWebSocketUpgrade(request)) {
      return response('Expected a WebSocket upgrade', {status: 426});
    }
    if (this.recordId === null) {
      return response('No such record', {status: 404});
    }
    const client = new URL(request.url).searchParams.get('client');
    const doc = this.getDoc();
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    // Yjs client ids are unsigned 53-bit integers (up to 16 digits).
    const clientID =
      client !== null &&
      /^\d{1,16}$/.test(client) &&
      Number.isSafeInteger(Number(client))
        ? Number(client)
        : null;
    ws.serializeAttachment({
      clientID,
      clock: clientID === null ? 0 : this.lastClock(clientID),
      left: false,
      since: Date.now(),
    } satisfies Attachment);
    send(
      ws,
      syncMessage(encoder => syncProtocol.writeSyncStep1(encoder, doc)),
    );
    const present = this.presentClients(clientID);
    if (present.length > 0) {
      send(ws, awarenessMessage(present));
    }
    return response(null, {status: 101, webSocket: pair[0]});
  }

  async webSocketMessage(
    ws: WebSocket,
    message: ArrayBuffer | string,
  ): Promise<void> {
    if (typeof message === 'string') {
      return;
    }
    if (this.dirty && !this.alarmSet && !this.indexingInAlarm) {
      // An index alarm that could not be set: tried again.
      this.scheduleAlarm();
    }
    try {
      const decoder = decoding.createDecoder(new Uint8Array(message));
      const type = decoding.readVarUint(decoder);
      if (type === MESSAGE_SYNC) {
        const step = decoding.readVarUint(decoder);
        if (step === syncProtocol.messageYjsSyncStep1) {
          // Answered with what the client lacks.
          const stateVector = decoding.readVarUint8Array(decoder);
          send(
            ws,
            syncMessage(encoder =>
              syncProtocol.writeSyncStep2(encoder, this.getDoc(), stateVector),
            ),
            true,
          );
        } else if (
          step === syncProtocol.messageYjsSyncStep2 ||
          step === syncProtocol.messageYjsUpdate
        ) {
          this.applyClientUpdate(ws, decoding.readVarUint8Array(decoder));
        }
      } else if (type === MESSAGE_AWARENESS) {
        this.receiveAwareness(ws, decoding.readVarUint8Array(decoder));
      } else if (type === MESSAGE_QUERY_AWARENESS) {
        const {clientID} = ws.deserializeAttachment() as Attachment;
        send(ws, awarenessMessage(this.presentClients(clientID)));
      }
    } catch (error) {
      // See PassingFailure for the close codes.
      console.error(`[${this.recordId}]`, error);
      try {
        if (error instanceof PassingFailure) {
          ws.close(1011, error.message);
        } else {
          ws.close(4400, 'Message not applied');
        }
      } catch {
        // Already closed.
      }
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    this.closed(ws);
    try {
      // Completes the closing handshake where the runtime does not reply
      // to the client's Close frame itself.
      ws.close(code, reason);
    } catch {
      // Already closed, or a code that cannot be sent (1005, 1006).
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.closed(ws);
  }

  private closed(ws: WebSocket): void {
    try {
      this.removeAwareness(ws);
    } catch (error) {
      console.error(`[${this.recordId}] presence not removed:`, error);
    }
    const others = this.ctx.getWebSockets().filter(socket => socket !== ws);
    if (others.length === 0 && this.logRows > 0) {
      // The last client left: store the document as one snapshot. The log
      // stays as it is if that fails.
      try {
        this.compact();
      } catch (error) {
        console.error(`[${this.recordId}] not compacted:`, error);
      }
    }
  }

  // Awareness (presence), relayed without y-protocols' Awareness class,
  // whose timer would keep the room awake. An awareness update is a count
  // followed by entries of client id, clock and state. A socket speaks only
  // for its own client (the `client` parameter of its URL); entries for
  // other clients are dropped.
  //
  // The room sends a client's entries on at clocks it picks: the current
  // time in milliseconds, or one above the last it sent for the client if
  // that is higher. The other clients accept an entry only at a clock above
  // the one they hold, and a removal (the room's when a socket closes, or a
  // client's own when its connection to the room drops) is at a clock the
  // client never learns of. As time only moves on, a client that connects
  // again shows at once, also after the room restarts, not once its own
  // clock has caught up. The sender gets its entry back at its own clock, which
  // changes nothing for it but tells @y/websocket the connection is alive:
  // a socket that receives nothing for 45 seconds reconnects, and the
  // client's own state, which it sends again every 15 seconds, is all it
  // receives in a room with no other activity.

  private receiveAwareness(ws: WebSocket, update: Uint8Array): void {
    const attachment = ws.deserializeAttachment() as Attachment;
    const {clientID, left} = attachment;
    if (left) {
      return;
    }
    if (clientID === null) {
      // A socket that named no client: its renewals come back to it only,
      // as the sign of a live connection.
      send(ws, awarenessMessage([]));
      return;
    }
    const decoder = decoding.createDecoder(update);
    let clock = attachment.clock;
    const relayed: AwarenessEntry[] = [];
    const echoed: AwarenessEntry[] = [];
    const count = decoding.readVarUint(decoder);
    for (let i = 0; i < count; i++) {
      const entry: AwarenessEntry = {
        clientID: decoding.readVarUint(decoder),
        clock: decoding.readVarUint(decoder),
        state: decoding.readVarString(decoder),
      };
      if (entry.clientID !== clientID || !isJSON(entry.state)) {
        // Another client's, or a state the other clients could not parse.
        continue;
      }
      clock = Math.max(Date.now(), clock + 1);
      const sent: AwarenessEntry = {...entry, clock};
      relayed.push(sent);
      echoed.push(entry);
      if (entry.state === 'null') {
        this.presence.delete(clientID);
        this.renewedAt.delete(clientID);
      } else {
        this.presence.set(clientID, sent);
        this.renewedAt.set(clientID, Date.now());
      }
    }
    if (relayed.length === 0) {
      return;
    }
    ws.serializeAttachment({...attachment, clock} satisfies Attachment);
    const message = awarenessMessage(relayed);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== ws) {
        send(socket, message);
      }
    }
    send(ws, awarenessMessage(echoed));
  }

  /** Tells the other sockets that a closed socket's client left. */
  private removeAwareness(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as Attachment;
    const {clientID, left, since} = attachment;
    if (clientID === null || left) {
      return;
    }
    // Removed once: the close and error events can both arrive.
    ws.serializeAttachment({...attachment, left: true} satisfies Attachment);
    const others = this.ctx.getWebSockets().filter(socket => socket !== ws);
    let clock = attachment.clock;
    for (const socket of others) {
      const other = socket.deserializeAttachment() as Attachment;
      if (other.clientID === clientID && !other.left) {
        if (other.since >= since) {
          // The client's new socket, open before this one's close: its
          // state stays.
          return;
        }
        // An older socket of the client's that has not closed yet (its
        // connection was lost without a close).
        clock = Math.max(clock, other.clock);
      }
    }
    this.presence.delete(clientID);
    this.renewedAt.delete(clientID);
    const removal: AwarenessEntry = {clientID, clock: clock + 1, state: 'null'};
    // For the client's next socket, whose entries must go out above it.
    this.removedClocks.delete(clientID);
    this.removedClocks.set(clientID, removal.clock);
    for (const removed of this.removedClocks.keys()) {
      if (this.removedClocks.size <= MAX_REMOVED_CLOCKS) {
        break;
      }
      this.removedClocks.delete(removed);
    }
    const message = awarenessMessage([removal]);
    for (const socket of others) {
      send(socket, message);
    }
  }

  /**
   * The highest clock the room sent `clientID`'s entries with, that the
   * other clients may hold: its removal's, or an open socket's of the
   * client (one whose connection was lost without a close yet).
   */
  private lastClock(clientID: number): number {
    let clock = this.removedClocks.get(clientID) ?? 0;
    for (const socket of this.ctx.getWebSockets()) {
      const other = socket.deserializeAttachment() as Attachment | null;
      if (other !== null && other.clientID === clientID) {
        clock = Math.max(clock, other.clock);
      }
    }
    return clock;
  }

  /**
   * The present clients' entries but `except`'s own, at new clocks (left out
   * after 30 seconds without a renewal, as y-protocols drops them, so that a
   * socket that died without a close does not bring its client back): a
   * client that connects again kept the clocks of the entries it had (its
   * provider removed their states when its connection dropped), and would
   * drop them at the same clocks.
   */
  private presentClients(except: number | null): AwarenessEntry[] {
    const present: AwarenessEntry[] = [];
    for (const entry of this.presence.values()) {
      const renewed = this.renewedAt.get(entry.clientID) ?? 0;
      if (entry.clientID === except || Date.now() - renewed > OUTDATED_MS) {
        continue;
      }
      let clock = Math.max(Date.now(), entry.clock + 1);
      const owners = this.ctx.getWebSockets().filter(socket => {
        const owner = socket.deserializeAttachment() as Attachment | null;
        return owner !== null && owner.clientID === entry.clientID;
      });
      for (const socket of owners) {
        const owner = socket.deserializeAttachment() as Attachment;
        clock = Math.max(clock, owner.clock + 1);
      }
      // The owner's next entry goes out above this one.
      for (const socket of owners) {
        const owner = socket.deserializeAttachment() as Attachment;
        socket.serializeAttachment({...owner, clock} satisfies Attachment);
      }
      const fresh: AwarenessEntry = {...entry, clock};
      this.presence.set(entry.clientID, fresh);
      present.push(fresh);
    }
    return present;
  }
}

function awarenessMessage(entries: readonly AwarenessEntry[]): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, entries.length);
  for (const {clientID, clock, state} of entries) {
    encoding.writeVarUint(update, clientID);
    encoding.writeVarUint(update, clock);
    encoding.writeVarString(update, state);
  }
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(update));
  return encoding.toUint8Array(encoder);
}

/** A Response, typed as the runtime's (see cloudflare-workers.d.ts). */
function response(body: string | null, init: ResponseInit): WorkersResponse {
  return new Response(body, init) as unknown as WorkersResponse;
}

/**
 * Sends `message`. A socket that is closing has its close event; any other
 * failure (a message over the runtime's size limit) closes it, so that the
 * client does not wait for a message that never came: with 1011, which
 * @y/websocket reconnects after, or with `permanent`'s 1009 for a reply the
 * next connection would need again (the record's state for a client that
 * connects).
 */
function send(ws: WebSocket, message: Uint8Array, permanent = false): void {
  try {
    ws.send(message);
  } catch (error) {
    if (ws.readyState === WEB_SOCKET_OPEN) {
      console.error('Message not sent:', error);
      try {
        ws.close(permanent ? 1009 : 1011, 'Message not sent');
      } catch {
        // Already closing.
      }
    }
  }
}

/** The bytes of `view` in an ArrayBuffer of their own, for a BLOB binding. */
function copy(view: Uint8Array): ArrayBuffer {
  return view.slice().buffer;
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function pendingStructsUpdate(doc: YDoc): Uint8Array | null {
  const pending = doc.store.pendingStructs;
  return pending ? pending.update : null;
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}

function isJSON(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
