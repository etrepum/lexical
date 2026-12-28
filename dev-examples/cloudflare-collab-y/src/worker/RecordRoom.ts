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
// - Sessions: the Worker signs users in (a name, trusted) and passes the
//   session to the room with each connection. A socket's presence carries
//   its user's name, whatever the page sends, and a presence client id is
//   one user's at a time.
// - Handshake: a page says, in its URL, which generation of the room its
//   document was made against and whether it holds edits of its own
//   (`checkYSession` on @lexical/y/server). The room admits a page whose
//   document it can sync with, and sends it the room's generation; it
//   closes the others with a code the page acts on (src/shared/protocol.ts).
// - Migration: a document stored at a layout below the floor of this
//   release of @lexical/y is migrated when the room loads it
//   (`prepareYRoom`), in one transaction with the base it was migrated
//   from and the edits the migration held back. The pages open at the
//   time are closed as stale: each hands its own edits off as a recovery
//   record (`storeRecovery`) and opens the record again.

import type {
  DurableObjectState,
  Request as WorkersRequest,
  Response as WorkersResponse,
  SqlStorage,
  WebSocket,
} from '@cloudflare/workers-types';

import {readYState, seedYState} from '@lexical/y/headless';
import {
  checkYSession,
  createYDoc,
  createYQuarantineRecord,
  describeYRoom,
  LAYOUT_VERSION,
  MIN_LAYOUT,
  prepareYRoom,
  SEED_LAYOUT,
  UNKNOWN_GENERATION,
  type YDoc,
  type YQuarantineRecord,
  type YRecordAcknowledgement,
  type YRecordSource,
  type YRoomDescription,
  type YSessionHandshake,
} from '@lexical/y/server';
import * as syncProtocol from '@y/protocols/sync';
import {
  applyUpdate,
  encodeIdSet,
  encodeStateAsUpdate,
  findRootTypeKey,
  type IdSet,
  Item,
  iterateStructsByIdSet,
  mergeIdSets,
  mergeUpdates,
  Node as YNode,
  type Transaction,
} from '@y/y';
import {DurableObject} from 'cloudflare:workers';
import {$createParagraphNode, $getRoot} from 'lexical';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

import {
  type FieldDefinition,
  FIELDS,
  headlessConfig,
  INDEX_TEXT_LENGTH,
  NAME_FIELD,
  ROOTS,
  type Session,
  SUMMARY_FIELD,
} from '../shared/fields';
import {
  isRole,
  MAX_RECORD_BYTES,
  mayEdit,
  mayEditAny,
  refusalOfContent,
} from '../shared/policy';
import {
  CLOSE_CODES,
  MESSAGE_GENERATION,
  MESSAGE_REFUSED,
  MESSAGE_SESSION,
  type RecoveryEntry,
  type RecoveryUpload,
} from '../shared/protocol';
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
/** How long after a failed load the document is loaded again. */
const LOAD_RETRY_MS = 10_000;
/** How many handoff records one session may store in a room... */
const MAX_RECOVERY_PER_SESSION = 20;
/** ...and all sessions together. */
const MAX_RECOVERY = 200;
/** The most client ids one update may add items under: a page has a few. */
const MAX_UPDATE_CLIENTS = 100;
/** Who the room's own writes are by: not a name a session can have. */
const ROOM_WRITER = '';
/** The most fields a recovery upload may list. */
const MAX_UPLOAD_FIELDS = 100;

/**
 * What storeRecovery answers: the acknowledgement, or why there is none
 * (`invalid`: not a recovery upload; `full`: the room keeps no more;
 * `collision`: a stored record of another payload has its id).
 */
export type RecoveryResult =
  | {readonly acknowledgement: YRecordAcknowledgement}
  | {readonly error: 'invalid' | 'full' | 'collision' | 'viewer'};
/** How much of each field's text the record page lists for a recovery. */
const RECOVERY_TEXT_LENGTH = 2000;

/** The room's tables, created with the record. */
const TABLES = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS snapshot (seq INTEGER PRIMARY KEY, data BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS writers (client TEXT PRIMARY KEY, user TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS bases (generation TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (generation, seq));
  CREATE TABLE IF NOT EXISTS recovery (id TEXT PRIMARY KEY, kind TEXT NOT NULL, session TEXT, author TEXT, received_at INTEGER NOT NULL, actionable INTEGER NOT NULL, fields TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery_parts (record TEXT NOT NULL, part TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (record, part, seq));`;

/**
 * The header the Worker passes a connection's session in (JSON, URI-encoded:
 * a header value is bytes): set by the Worker only, as a request reaches the
 * room through it alone.
 */
export const SESSION_HEADER = 'X-Record-Session';

/**
 * A failure of the room's own (loading or storing the document), taken as
 * passing: the socket is closed with 1011, and its client reconnects with
 * backoff and sends what the room lacks again. Any other error while
 * handling a message (one that cannot be decoded, an update Yjs refuses)
 * closes its sender with 4400, which @y/websocket does not reconnect after,
 * as it would send the same message again.
 */
class PassingFailure extends Error {}

/**
 * An edit the record does not accept from its sender (see policy.ts): the
 * socket is sent what was refused (MESSAGE_REFUSED), then closed with 4422 and
 * the message, which the page shows.
 */
class RefusedEdit extends Error {
  constructor(
    message: string,
    /** The field that broke a rule, or null: the update as a whole did. */
    readonly root: string | null = null,
  ) {
    super(message);
  }
}

/** y-protocols' outdatedTimeout: a state not renewed for this long is gone. */
const OUTDATED_MS = 30_000;

/**
 * The longest presence state relayed, in UTF-16 code units: a name, a color
 * and a cursor per field take a few hundred.
 */
const MAX_PRESENCE_LENGTH = 16_384;

/**
 * How long a socket that sends no presence holds its client id against
 * another session's: well past a hidden tab's throttled timers (once a
 * minute in Chrome), which renew presence every 15 seconds otherwise.
 */
const TAKEOVER_MS = 180_000;

/** How many removed clients' clocks the room keeps in memory. */
const MAX_REMOVED_CLOCKS = 1000;

/** WebSocket's readyState while open. */
const WEB_SOCKET_OPEN = 1;

/** The origin of the updates clients send (see applyClientUpdate). */
const CLIENT = Symbol('client');

/** What each socket keeps across hibernation. */
interface Attachment {
  /**
   * The signed-in user (see SESSION_HEADER). Kept while the socket is open:
   * an app that takes a role away closes the user's sockets too.
   */
  readonly session: Session;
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
  /** When the socket last sent its client's state (Date.now()). */
  readonly renewed?: number;
  /**
   * How many migrations the room had run when the socket connected (absent
   * for a socket from before rooms counted them: none).
   */
  readonly migrations?: number;
  /**
   * Whether the room has answered the socket's sync step 1. Until then it
   * sends the socket no changes: a page takes the room's generation with
   * that answer, and must hold nothing of the document before it.
   */
  readonly synced: boolean;
  /**
   * Whether the socket sent its sync step 2: everything its page holds that
   * the room lacks. An update before that can build on edits the room does
   * not have yet, and is in the step 2 as well, so it is ignored.
   */
  readonly received: boolean;
}

/** An awareness entry: a client's state (JSON, `'null'` to remove it). */
interface AwarenessEntry {
  readonly clientID: number;
  readonly clock: number;
  readonly state: string;
}

/** A document whose only content is an empty `field`. */
function seedField(field: FieldDefinition): Uint8Array {
  return seedYState(headlessConfig(field), () => {
    $getRoot().append($createParagraphNode());
  });
}

/** The text of `field` in the document at `state`; throws if unreadable. */
function fieldText(state: Uint8Array, field: FieldDefinition): string {
  return readYState(state, headlessConfig(field), () =>
    $getRoot().getTextContent(),
  );
}

function refusedMessage(
  root: string | null,
  inserted: IdSet,
  deleted: IdSet,
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_REFUSED);
  encoding.writeVarString(encoder, root ?? '');
  encoding.writeVarUint8Array(encoder, encodeIdSet(inserted));
  encoding.writeVarUint8Array(encoder, encodeIdSet(deleted));
  return encoding.toUint8Array(encoder);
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

/**
 * Only this example's Worker holds the binding: every method here, the
 * TypeScript-private ones included, can be called over RPC by code that has
 * the stub, so an app that hands the stub on should make its internals
 * `#private` or module functions.
 */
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
  /**
   * The room's incarnation (see getYGeneration), made when the record is
   * created; for a record created before rooms had one, made on its first
   * wake since, and marked inherited.
   */
  private incarnation = '';
  private inherited = false;
  /** The SEED_LAYOUT the incarnation was issued under. */
  private seedContract = SEED_LAYOUT;
  /** How many migrations the room ran (see isStale). */
  private migrations = 0;
  /** When loading the document last failed (see getDoc). */
  private loadFailedAt = -Infinity;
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
    this.migrations = Number(meta.get('migrations') ?? 0);
    // Tables a record created before them lacks.
    this.sql.exec(TABLES);
    const incarnation = meta.get('incarnation');
    if (incarnation === undefined) {
      this.incarnation = crypto.randomUUID();
      this.inherited = true;
      this.seedContract = SEED_LAYOUT;
      this.ctx.storage.transactionSync(() => {
        this.writeMeta('incarnation', this.incarnation);
        this.writeMeta('inherited', '1');
        this.writeMeta('seed_contract', String(SEED_LAYOUT));
      });
    } else {
      this.incarnation = incarnation;
      this.inherited = meta.has('inherited');
      this.seedContract = Number(meta.get('seed_contract'));
    }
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
      // A load that failed is not tried again for a while: every page
      // reconnects every few seconds, and a load reads the whole document.
      if (Date.now() - this.loadFailedAt < LOAD_RETRY_MS) {
        throw new PassingFailure('Document not loaded (failed recently)');
      }
      try {
        this.loadDoc();
        this.seedMissing(this.doc!);
      } catch (error) {
        // Set by loadDoc, if a field could not be seeded.
        const doc = this.doc as YDoc | null;
        this.doc = null;
        if (doc !== null) {
          doc.destroy();
        }
        this.loadFailedAt = Date.now();
        throw new PassingFailure('Document not loaded', {cause: error});
      }
    }
    return this.doc!;
  }

  /**
   * Seeds the fields added since the record was created. A generation names
   * every root, so the record has another one from then on: the document as
   * it was is stored as the base of the one before, for the pages that hand
   * off what they hold of it.
   */
  private seedMissing(doc: YDoc): void {
    const present = presentRoots(doc);
    const missing = FIELDS.filter(({root}) => !present.includes(root));
    if (missing.length === 0) {
      return;
    }
    const {generation} = this.describe(doc, present);
    const seeds = missing.map(seedField);
    const {dirty, logBytes, logRows} = this;
    try {
      this.ctx.storage.transactionSync(() => {
        this.writeBase(generation, encodeStateAsUpdate(doc));
        for (const seed of seeds) {
          // Stored like any change the room makes (onUpdate).
          applyUpdate(doc, seed);
        }
      });
    } catch (error) {
      // As stored: the transaction was rolled back, maybe its alarm too
      // (setting one again is harmless).
      this.dirty = dirty;
      this.logBytes = logBytes;
      this.logRows = logRows;
      this.alarmSet = false;
      throw error;
    }
  }

  /** The stored document (the snapshot and the log), or null. */
  private readStored(): Uint8Array | null {
    const chunks = this.sql
      .exec<{data: ArrayBuffer}>('SELECT data FROM snapshot ORDER BY seq')
      .toArray()
      .map(row => new Uint8Array(row.data));
    const updates = this.sql
      .exec<{data: ArrayBuffer}>('SELECT data FROM updates ORDER BY seq')
      .toArray()
      .map(row => new Uint8Array(row.data));
    const parts = chunks.length > 0 ? [concat(chunks), ...updates] : updates;
    return parts.length > 0 ? mergeUpdates(parts) : null;
  }

  private loadDoc(): void {
    const stored = this.readStored();
    // createYDoc(stored) rather than applying the stored state to an empty
    // document: it shows what the document that encoded the state showed,
    // a struct integrated across a clock gap included. It also turns
    // Yjs's format cleanup off, as on the clients: with it on, the room
    // would delete format items that the clients keep, and send those
    // deletions to everyone.
    const doc = createYDoc(stored);
    let layouts;
    try {
      layouts = this.describe(doc).layouts;
    } catch (error) {
      doc.destroy();
      throw error;
    }
    if (stored === null || layouts === null || layouts[0] >= MIN_LAYOUT) {
      this.attach(doc);
      return;
    }
    let migrated;
    try {
      migrated = this.migrate(
        stored,
        layouts,
        this.describe(doc, presentRoots(doc)).generation,
      );
    } catch (error) {
      doc.destroy();
      throw error;
    }
    if (migrated === null) {
      this.attach(doc);
      return;
    }
    doc.destroy();
    // The pages open now hold documents of the generation before (their
    // sockets' migration count is behind, so their messages still under way
    // are dropped, see webSocketMessage): each hands its edits off and
    // opens the record again (see the page's stale handling).
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_CODES.stale, 'The record was migrated');
      } catch {
        // Already closing.
      }
    }
    this.attach(createYDoc(migrated));
    // Held-back edits left the fields: the index is written again.
    try {
      this.setDirty(true);
      this.scheduleAlarm();
    } catch (error) {
      console.error(`[${this.recordId}] not marked for indexing:`, error);
    }
  }

  /**
   * Migrates a stored document below the layout floor (y-server.md,
   * "Migrating stored documents"), storing in one transaction the migrated
   * document, the stored one as the base of its generation, and the edits
   * the migration held back as a `pending` recovery record; null when
   * nothing needed migrating (nothing is stored). Throws when
   * the migration is refused: nothing is stored, and the room stays as it
   * is (every connection fails) until a release that can migrate it.
   * `generation` is the stored document's, of the fields it has.
   */
  private migrate(
    stored: Uint8Array,
    layouts: readonly [number, number],
    generation: string,
  ): Uint8Array | null {
    let prepared;
    try {
      prepared = prepareYRoom(stored, {
        incarnation: this.incarnation,
        roots: ROOTS,
      });
    } catch (error) {
      console.error(`[${this.recordId}] not migrated:`, error);
      throw error;
    }
    if (!prepared.changed) {
      return null;
    }
    const {write} = prepared;
    const pending =
      write.pending === null
        ? null
        : createYQuarantineRecord(
            {
              kind: 'pending',
              pending: write.pending,
              receivedAt: Date.now(),
              source: {
                generation: write.base.generation,
                incarnation: this.incarnation,
                layouts,
                renderer: null,
                schemaVersion: null,
              },
              stored,
            },
            {generation: write.generation, state: write.state},
          );
    this.ctx.storage.transactionSync(() => {
      this.writeSnapshot(write.state);
      this.writeBase(write.base.generation, write.base.state);
      if (generation !== write.base.generation) {
        // The pages' generation, if this release also adds fields.
        this.writeBase(generation, write.base.state);
      }
      if (pending !== null) {
        this.storeRecord(pending, null, null, []);
      }
      this.writeMeta('migrations', String(this.migrations + 1));
    });
    this.migrations++;
    this.logRows = 0;
    this.logBytes = 0;
    console.warn(
      `[${this.recordId}] migrated from layout ${layouts[0]} to ${LAYOUT_VERSION}`,
    );
    return write.state;
  }

  private describe(doc: YDoc, roots = ROOTS): YRoomDescription {
    return describeYRoom(doc, {
      incarnation: this.incarnation,
      inherited: this.inherited,
      roots,
      seedContract: this.seedContract,
    });
  }

  /** Stores `state` as the base of `generation` (in a transaction). */
  private writeBase(generation: string, state: Uint8Array): void {
    this.sql.exec('DELETE FROM bases WHERE generation = ?', generation);
    chunked(state).forEach((data, seq) =>
      this.sql.exec(
        'INSERT INTO bases (generation, seq, data) VALUES (?, ?, ?)',
        generation,
        seq,
        data,
      ),
    );
  }

  /** The stored base of `generation` (see migrate, seedMissing), or null. */
  private readBase(generation: string): Uint8Array | null {
    const chunks = this.sql
      .exec<{data: ArrayBuffer}>(
        'SELECT data FROM bases WHERE generation = ? ORDER BY seq',
        generation,
      )
      .toArray()
      .map(row => new Uint8Array(row.data));
    return chunks.length > 0 ? concat(chunks) : null;
  }

  private attach(doc: YDoc): void {
    doc.on(
      'update',
      (
        update: Uint8Array,
        origin: unknown,
        _doc: unknown,
        {insertSet}: Transaction,
      ) => this.onUpdate(update, origin, insertSet.clients.keys()),
    );
    this.doc = doc;
  }

  /**
   * Every change to the document. One a client sent is stored and sent on
   * by applyClientUpdate; one the room makes (a seed) is stored here.
   */
  private onUpdate(
    update: Uint8Array,
    origin: unknown,
    clients: Iterable<number>,
  ): void {
    this.changes++;
    if (origin === CLIENT) {
      this.integrated.push(update);
      return;
    }
    this.setDirty(true);
    this.claimClients(clients, ROOM_WRITER);
    this.store(update);
    this.sendOn([update]);
  }

  /** Sends stored changes to every synced socket but `except`. */
  private sendOn(
    updates: readonly Uint8Array[],
    except: WebSocket | null = null,
  ): void {
    for (const update of updates) {
      const message = syncMessage(encoder =>
        syncProtocol.writeUpdate(encoder, update),
      );
      for (const ws of this.ctx.getWebSockets()) {
        if (
          ws !== except &&
          (ws.deserializeAttachment() as Attachment).synced
        ) {
          send(ws, message);
        }
      }
    }
    this.scheduleAlarm();
  }

  /** Applies and stores an update a client sent (sync step 2 or update). */
  private applyClientUpdate(ws: WebSocket, update: Uint8Array): void {
    const doc = this.getDoc();
    const changes = this.changes;
    // Pages are admitted against what describe() reads (see refusalOf), and
    // no page's update may move it: only the room's own seeds and migrations
    // do. One that did could shut every page out of the record.
    let gate: string | undefined;
    this.integrated = [];
    let refused = false;
    let writers: ReadonlySet<number> = new Set();
    const {session} = ws.deserializeAttachment() as Attachment;
    // Only a record stored before the room refused such updates.
    const held = holdsBack(doc);
    try {
      // The room's own failure if it throws (1011), not the page's.
      gate = gateOf(this.describe(doc));
      try {
        const {roots, clients, inserted, deleted} = applyAndList(doc, update);
        // Everything an update builds on is in the room by now (see
        // Attachment's `received`). Kept, a part Yjs holds back would be
        // integrated by someone else's update, or by loading the document,
        // unchecked.
        if (!held && holdsBack(doc)) {
          throw new Error('Update depends on one the room does not have');
        }
        if (gateOf(this.describe(doc)) !== gate) {
          throw new Error('Update changes who can open the record');
        }
        try {
          this.checkEdit(doc, roots, clients.size > 0, session);
          this.checkWriters(clients, session);
        } catch (error) {
          if (error instanceof RefusedEdit) {
            // What the update changed here, not all it holds: a page's
            // first one lists every deletion the page knows of.
            send(ws, refusedMessage(error.root, inserted, deleted));
          }
          throw error;
        }
        writers = clients;
      } catch (error) {
        refused = !(error instanceof PassingFailure);
        throw error;
      }
      if (this.changes !== changes) {
        // Dirty first: the flag is persisted, and a compaction that fails
        // after the update is stored leaves it set.
        this.setDirty(true);
        this.claimClients(writers, session.name);
        this.store(update);
      }
    } catch (error) {
      this.integrated = [];
      if (this.changes !== changes || holdsBack(doc)) {
        // Changed in memory but not stored, or stored but not sent on:
        // forget the document, so that it is loaded again from storage.
        this.doc = null;
        doc.destroy();
        // After a failure to store, close every other socket too, so that
        // every client syncs again (sending what the room lacks). A refused
        // update was neither stored nor sent on: the others go on.
        for (const socket of refused ? [] : this.ctx.getWebSockets()) {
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
      // Not to the sender, which gets its whole update back below.
      this.sendOn(integrated, ws);
    }
    // The whole update goes back to its sender, which counts it as stored
    // (@y/websocket's sync status), the parts the room already had included.
    send(
      ws,
      syncMessage(encoder => syncProtocol.writeUpdate(encoder, update)),
    );
  }

  /**
   * Throws unless the record accepts what an update left in `doc`: the
   * sender may change every root it wrote to, each still reads as its field
   * (its nodes are ones the editors know, stored as they store them), and
   * the field's rules hold (see policy.ts). `doc` holds the update already,
   * and nothing else does: applyClientUpdate drops it on a refusal.
   *
   * It reads each changed field whole, on every update: see README.md for
   * what that costs.
   */
  private checkEdit(
    doc: YDoc,
    roots: ReadonlySet<string | null>,
    adds: boolean,
    session: Session,
  ): void {
    if (roots.size === 0) {
      return;
    }
    for (const root of roots) {
      if (root === null) {
        // Nothing of it is left to see or to check.
        if (!mayEditAny(session.role)) {
          throw new RefusedEdit('You may not change this record');
        }
        continue;
      }
      const field = FIELDS.find(one => one.root === root);
      if (field === undefined) {
        throw new Error(`Update writes to an unknown root (${root})`);
      }
      if (!mayEdit(session.role, root)) {
        throw new RefusedEdit(`You may not change ${field.label}`, root);
      }
    }
    const state = encodeStateAsUpdate(doc);
    if (adds && state.byteLength > MAX_RECORD_BYTES) {
      // Not for an update that only deletes, though that can take a few
      // bytes more at first (Yjs splits the item it deletes from).
      throw new RefusedEdit('The record is full: delete something first');
    }
    for (const field of FIELDS.filter(({root}) => roots.has(root))) {
      // Throws if the field would be read only (YHeadlessError): refused
      // like any update the room cannot use, as no page sends one.
      const refusal = refusalOfContent({
        after: fieldText(state, field),
        before: () => fieldText(this.readForCheck(), field),
        field,
        session,
      });
      if (refusal !== null) {
        throw new RefusedEdit(refusal, field.root);
      }
    }
  }

  /**
   * Throws unless the update's items are the sender's own: Yjs numbers a
   * client's items, and drops one whose number it knows. So a user who
   * writes under another's client id, numbers that one has not sent yet,
   * would make the room drop the other's edits when they come. An id is the
   * user's who first connects or writes with it.
   */
  private checkWriters(clients: ReadonlySet<number>, session: Session): void {
    if (clients.size > MAX_UPDATE_CLIENTS) {
      throw new Error('Update writes under too many client ids');
    }
    for (const client of clients) {
      if (this.isOthers(client, session.name)) {
        throw new RefusedEdit('It holds edits of another user');
      }
    }
  }

  /**
   * Whether `client` is the id of another writer than `user`: users by name,
   * as this demo knows them (an app has a user id).
   */
  private isOthers(client: number, user: string): boolean {
    try {
      return this.sql
        .exec<{user: string}>(
          'SELECT user FROM writers WHERE client = ?',
          String(client),
        )
        .toArray()
        .some(row => row.user !== user);
    } catch (error) {
      throw new PassingFailure('Client id not checked', {cause: error});
    }
  }

  /** Makes the ids `user`'s from now on, those that are no one's yet. */
  private claimClients(clients: Iterable<number>, user: string): void {
    for (const client of clients) {
      this.sql.exec(
        'INSERT OR IGNORE INTO writers (client, user) VALUES (?, ?)',
        String(client),
        user,
      );
    }
  }

  /** Whether `user` ever opened the record with a role that may edit it. */
  private hasWritten(user: string): boolean {
    return (
      this.sql
        .exec('SELECT 1 FROM writers WHERE user = ? LIMIT 1', user)
        .toArray().length > 0
    );
  }

  private readForCheck(): Uint8Array {
    try {
      return this.readStored()!;
    } catch (error) {
      // The room's failure, not the sender's.
      throw new PassingFailure('Document not read', {cause: error});
    }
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
    this.ctx.storage.transactionSync(() => this.writeSnapshot(state));
    this.logRows = 0;
    this.logBytes = 0;
  }

  /** Stores `state` as the whole document (in a transaction). */
  private writeSnapshot(state: Uint8Array): void {
    this.sql.exec('DELETE FROM snapshot');
    chunked(state).forEach((data, seq) =>
      this.sql.exec(
        'INSERT INTO snapshot (seq, data) VALUES (?, ?)',
        seq,
        data,
      ),
    );
    this.sql.exec('DELETE FROM updates');
  }

  private writeMeta(key: string, value: string): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',
      key,
      value,
    );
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
        if (error instanceof PassingFailure) {
          // The document does not load: tried again with the next
          // connection or change (webSocketMessage), not every minute.
          return;
        }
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
        return indexText(fieldText(state, field));
      } catch (error) {
        console.warn(`[${root}] not indexed:`, error);
        return null;
      }
    };
    const name = text(NAME_FIELD);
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
    const seeded = FIELDS.map(seedField);
    // All or nothing: a room whose creation failed stores nothing.
    // eslint-disable-next-line compat/compat -- Workers have it (flagged here only).
    const incarnation = crypto.randomUUID();
    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(TABLES);
        this.attach(createYDoc());
        for (const state of seeded) {
          // Stored like any change the room makes (onUpdate).
          applyUpdate(this.doc!, state);
        }
        this.writeMeta('id', id);
        this.writeMeta('incarnation', incarnation);
        this.writeMeta('seed_contract', String(SEED_LAYOUT));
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
    this.incarnation = incarnation;
    this.inherited = false;
    this.seedContract = SEED_LAYOUT;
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

  /**
   * Stores a stale page's edits as a `handoff` recovery record (RPC from
   * the Worker), and returns its acknowledgement, which the page checks
   * before it drops them, or why it was refused: not an upload (invalid),
   * the room's limits (full), another upload under the same id
   * (collision), or a user who never could edit the record (viewer).
   */
  async storeRecovery(
    body: ArrayBuffer,
    session: Session,
  ): Promise<RecoveryResult> {
    if (this.recordId === null) {
      return {error: 'invalid'};
    }
    if (!mayEditAny(session.role) && !this.hasWritten(session.name)) {
      // One who could, and is a viewer since, still has edits to hand off.
      return {error: 'viewer'};
    }
    let upload: unknown;
    try {
      upload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return {error: 'invalid'};
    }
    const checked = checkUpload(upload);
    if (checked === null) {
      return {error: 'invalid'};
    }
    const {
      replica,
      generation,
      layouts,
      schemaVersion,
      snapshot,
      clients,
      fields,
    } = checked;
    const source: YRecordSource = {
      generation,
      // Inside the generation, which a record keeps as it is.
      incarnation: null,
      layouts,
      renderer: null,
      schemaVersion,
    };
    // What the edits are compared with: the base a migration kept for the
    // page's generation, else the room's document if it is the room's own
    // (a page refused as stale for another reason, its layout say).
    // Loaded first: loading may migrate, which stores the base.
    let doc: YDoc | null = null;
    try {
      doc = this.getDoc();
    } catch (error) {
      // A document that does not load: the base a migration kept, if any.
      console.warn(`[${this.recordId}] handoff without the document:`, error);
    }
    let base = generation === null ? null : this.readBase(generation);
    if (
      base === null &&
      doc !== null &&
      generation !== null &&
      generation === this.describe(doc).generation
    ) {
      base = encodeStateAsUpdate(doc);
    }
    let created: YQuarantineRecord;
    try {
      created = createYQuarantineRecord(
        {
          clients,
          // One draft for the record's fields, by root.
          draft: {
            differs: fields.some(field => field.differs),
            json: Object.fromEntries(
              fields.map(field => [field.root, field.json]),
            ),
          },
          kind: 'handoff',
          // Unknown to the room (what else delivered updates to the page).
          peers: true,
          receivedAt: Date.now(),
          replica,
          session: session.id,
          snapshot,
          source,
        },
        base === null || generation === null ? null : {generation, state: base},
      );
    } catch (error) {
      console.warn(`[${this.recordId}] recovery refused:`, error);
      return {error: 'invalid'};
    }
    // Kept per replica (the hash leaves the replica out), so that another
    // page's equal material is a record of its own, and a retry of this
    // page's upload is the same record.
    const record = {...created, id: `${replica}:${created.hash}`};
    const exists =
      this.sql.exec('SELECT id FROM recovery WHERE id = ?', record.id).toArray()
        .length > 0;
    if (!record.actionable) {
      // Nothing the base lacks (the room's document, or the base a
      // migration kept, both stored): acknowledged, and nothing is kept. A
      // page hands off whenever it wrote, also what the room already has.
    } else if (!exists) {
      const {mine, all} = this.sql
        .exec<{mine: number; all: number}>(
          `SELECT COUNT(*) AS "all", SUM(session = ?) AS mine FROM recovery
           WHERE kind = 'handoff'`,
          session.id,
        )
        .one();
      if ((mine ?? 0) >= MAX_RECOVERY_PER_SESSION || all >= MAX_RECOVERY) {
        // One session's uploads never crowd the others' out, and the
        // room's storage stays bounded (anyone can sign in, though).
        console.warn(`[${this.recordId}] recovery refused: too many`);
        return {error: 'full'};
      }
      // The text listed is the record's own fields' only, which keeps the
      // whole list (listRecovery) a few MB at most.
      const listed = fields.filter(field => ROOTS.includes(field.root));
      this.ctx.storage.transactionSync(() =>
        this.storeRecord(record, session.id, session.name, listed),
      );
    } else if (!sameBytes(this.readPart(record.id, 'snapshot'), snapshot)) {
      // Equal hashes are not proof of equal material: not acknowledged.
      console.warn(`[${this.recordId}] recovery hash collision: ${record.id}`);
      return {error: 'collision'};
    }
    const acknowledgement: YRecordAcknowledgement = {
      hash: record.hash,
      record: record.id,
      replica,
      room: this.recordId,
      sourceGeneration: generation ?? UNKNOWN_GENERATION,
      v: 1,
    };
    return {acknowledgement};
  }

  /** The record's recovery records, newest first (RPC from the Worker). */
  async listRecovery(): Promise<RecoveryEntry[]> {
    if (this.recordId === null) {
      return [];
    }
    return this.sql
      .exec<{
        id: string;
        kind: string;
        author: string | null;
        received_at: number;
        fields: string;
      }>(
        // A pending record that holds nothing new is kept, not listed. All
        // of them: MAX_RECOVERY handoffs at most, and a pending record for
        // each migration.
        `SELECT id, kind, author, received_at, fields FROM recovery
         WHERE actionable = 1 ORDER BY received_at DESC`,
      )
      .toArray()
      .map(row => ({
        author: row.author,
        fields: JSON.parse(row.fields),
        id: row.id,
        kind: row.kind,
        receivedAt: row.received_at,
      }));
  }

  /** A recovery record's fields, their text whole, or null (RPC). */
  async readRecovery(id: string): Promise<RecoveryEntry['fields'] | null> {
    const text = this.recordId === null ? null : this.readPart(id, 'text');
    return text === null ? null : JSON.parse(new TextDecoder().decode(text));
  }

  /** A stored recovery record's part (see storeRecord), or null. */
  private readPart(record: string, part: string): Uint8Array | null {
    const chunks = this.sql
      .exec<{data: ArrayBuffer}>(
        'SELECT data FROM recovery_parts WHERE record = ? AND part = ? ORDER BY seq',
        record,
        part,
      )
      .toArray()
      .map(row => new Uint8Array(row.data));
    return chunks.length > 0 ? concat(chunks) : null;
  }

  /**
   * Stores a recovery record (in a transaction): its bytes in parts, in
   * chunks, and the rest as JSON, with what the record page lists.
   */
  private storeRecord(
    record: YQuarantineRecord,
    session: string | null,
    author: string | null,
    fields: readonly {readonly root: string; readonly text: string}[],
  ): void {
    const {snapshot, deltas, queue, ...rest} = record;
    const whole: RecoveryEntry['fields'] = fields.map(({root, text}) => ({
      cut: false,
      root,
      text,
    }));
    const parts: (readonly [string, Uint8Array])[] = [
      ...(snapshot === null ? [] : [['snapshot', snapshot] as const]),
      ...deltas.map((delta, i) => [`delta:${i}`, delta] as const),
      ...queue.map((update, i) => [`queue:${i}`, update] as const),
      // The list has only the start of a long text (see readRecovery).
      ['text', new TextEncoder().encode(JSON.stringify(whole))],
      // The rest, signals' bytes as arrays (none in this example's kinds).
      [
        'record',
        new TextEncoder().encode(
          JSON.stringify(rest, (_key, value: unknown) =>
            value instanceof Uint8Array ? Array.from(value) : value,
          ),
        ),
      ],
    ];
    this.sql.exec(
      `INSERT INTO recovery (id, kind, session, author, received_at, actionable, fields)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.kind,
      session,
      author,
      record.receivedAt,
      record.actionable ? 1 : 0,
      JSON.stringify(
        whole.map(({root, text}) => ({
          cut: text.length > RECOVERY_TEXT_LENGTH,
          root,
          // Not half of a surrogate pair.
          text: text
            .slice(0, RECOVERY_TEXT_LENGTH)
            .replace(/[\uD800-\uDBFF]$/, ''),
        })),
      ),
    );
    for (const [part, bytes] of parts) {
      chunked(bytes).forEach((data, seq) =>
        this.sql.exec(
          'INSERT INTO recovery_parts (record, part, seq, data) VALUES (?, ?, ?, ?)',
          record.id,
          part,
          seq,
          data,
        ),
      );
    }
  }

  /**
   * A WebSocket upgrade, forwarded by the Worker with the user's session.
   * A session the handshake does not admit is closed at once, with the
   * code that tells the page what to do (see CLOSE_CODES).
   */
  async fetch(request: WorkersRequest): Promise<WorkersResponse> {
    if (!isWebSocketUpgrade(request)) {
      return response('Expected a WebSocket upgrade', {status: 426});
    }
    if (this.recordId === null) {
      return closedWebSocket(CLOSE_CODES.notFound, 'No such record');
    }
    const session = parseSession(request.headers.get(SESSION_HEADER));
    if (session === null) {
      return closedWebSocket(CLOSE_CODES.signedOut, 'Sign in again');
    }
    const params = new URL(request.url).searchParams;
    const clientID = parseClientID(params.get('client'));
    const handshake = parseHandshake(params.get('handshake'));
    let refusal: {code: number; reason: string} | null = null;
    let room: {doc: YDoc; generation: string} | null = null;
    try {
      const doc = this.getDoc();
      const description = this.describe(doc);
      refusal = refusalOf(description, handshake);
      room = {doc, generation: description.generation};
    } catch (error) {
      // The document could not be loaded (or migrated): 1011, which the
      // page reconnects after, with backoff.
      console.error(`[${this.recordId}]`, error);
      refusal = {code: 1011, reason: 'Document not loaded'};
    }
    if (refusal !== null || room === null) {
      // Closed at once, outside the room's own sockets.
      return refusal === null
        ? closedWebSocket(1011, 'Document not loaded')
        : closedWebSocket(refusal.code, refusal.reason);
    }
    const {doc, generation} = room;
    if (
      clientID !== null &&
      (this.isOthers(clientID, session.name) ||
        this.clientTaken(clientID, session.id))
    ) {
      return closedWebSocket(CLOSE_CODES.clientInUse, 'Client id in use');
    }
    if (clientID !== null && mayEditAny(session.role)) {
      // Before others see the id: what the page writes comes under it.
      this.claimClients([clientID], session.name);
    }
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment({
      clientID,
      clock: clientID === null ? 0 : this.lastClock(clientID),
      left: false,
      migrations: this.migrations,
      received: false,
      session,
      since: Date.now(),
      synced: false,
    } satisfies Attachment);
    send(
      ws,
      syncMessage(encoder => syncProtocol.writeSyncStep1(encoder, doc)),
    );
    // The generation the page's document is now made against.
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, MESSAGE_GENERATION);
    encoding.writeVarString(message, generation);
    send(ws, encoding.toUint8Array(message));
    const who = encoding.createEncoder();
    encoding.writeVarUint(who, MESSAGE_SESSION);
    encoding.writeVarString(who, JSON.stringify(session));
    send(ws, encoding.toUint8Array(who));
    const present = this.presentClients(clientID);
    if (present.length > 0) {
      send(ws, awarenessMessage(present));
    }
    return response(null, {status: 101, webSocket: pair[0]});
  }

  /**
   * Whether a migration ran since `ws` connected: its page's document is of
   * the generation before (see loadDoc).
   */
  private isStale(ws: WebSocket): boolean {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    return (
      attachment !== null && (attachment.migrations ?? 0) !== this.migrations
    );
  }

  /**
   * Whether another session holds `clientID`: a presence client id is one
   * session's at a time, so that no page speaks for (or removes) another
   * user's presence. A holder that sent no state for TAKEOVER_MS (a half
   * open connection: most often the same user's page, signed in again) is
   * closed instead, and the id is the new socket's. A page refused, or
   * closed, so connects again with a new one.
   */
  private clientTaken(clientID: number, session: string): boolean {
    for (const socket of this.ctx.getWebSockets()) {
      const other = socket.deserializeAttachment() as Attachment | null;
      if (
        other === null ||
        other.clientID !== clientID ||
        other.left ||
        // Closed by the room (its close event not handled yet).
        socket.readyState !== WEB_SOCKET_OPEN ||
        other.session.id === session
      ) {
        continue;
      }
      if (Date.now() - (other.renewed ?? other.since) <= TAKEOVER_MS) {
        return true;
      }
      // No longer the id's holder: the others drop its state now, its late
      // messages are not relayed and its close removes nothing.
      this.removeAwareness(socket);
      try {
        socket.close(CLOSE_CODES.clientInUse, 'Client id in use');
      } catch {
        // Already closing.
      }
    }
    return false;
  }

  async webSocketMessage(
    ws: WebSocket,
    message: ArrayBuffer | string,
  ): Promise<void> {
    if (
      typeof message === 'string' ||
      ws.readyState !== WEB_SOCKET_OPEN ||
      this.isStale(ws)
    ) {
      // Not a y-websocket message, or one on its way when the room closed
      // the socket: it can build on one the room did not store, and the page
      // sends its edits again when it reconnects (or hands them off, if a
      // migration made its document stale).
      return;
    }
    try {
      const decoder = decoding.createDecoder(new Uint8Array(message));
      const type = decoding.readVarUint(decoder);
      if (type === MESSAGE_SYNC) {
        if (this.dirty && !this.alarmSet && !this.indexingInAlarm) {
          // An index alarm that could not be set, or a failed load: tried
          // again with the next sync (not every presence renewal).
          this.scheduleAlarm();
        }
        // A migration while loading the document closes every socket:
        // this one's message was made against the generation before.
        this.getDoc();
        if (this.isStale(ws)) {
          return;
        }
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
          ws.serializeAttachment({
            ...(ws.deserializeAttachment() as Attachment),
            synced: true,
          } satisfies Attachment);
        } else if (step === syncProtocol.messageYjsSyncStep2) {
          this.applyClientUpdate(ws, decoding.readVarUint8Array(decoder));
          ws.serializeAttachment({
            ...(ws.deserializeAttachment() as Attachment),
            received: true,
          } satisfies Attachment);
        } else if (
          step === syncProtocol.messageYjsUpdate &&
          (ws.deserializeAttachment() as Attachment).received
        ) {
          this.applyClientUpdate(ws, decoding.readVarUint8Array(decoder));
        }
      } else if (type === MESSAGE_AWARENESS) {
        this.receiveAwareness(ws, decoding.readVarUint8Array(decoder));
      } else if (
        type === MESSAGE_GENERATION ||
        type === MESSAGE_SESSION ||
        type === MESSAGE_REFUSED
      ) {
        // The room's own message types: not ones a page sends.
        throw new Error('Unexpected message');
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
        } else if (error instanceof RefusedEdit) {
          ws.close(CLOSE_CODES.refusedEdit, error.message);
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
    // Sockets the room closed (a takeover, a migration, a reload) are not
    // clients, though they are listed until their close completes.
    const others = this.ctx
      .getWebSockets()
      .filter(socket => socket !== ws && socket.readyState === WEB_SOCKET_OPEN);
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
    const {clientID, left, session} = attachment;
    if (left) {
      return;
    }
    if (clientID === null) {
      // A socket that named no client: its renewals come back to it only,
      // as the sign of a live connection.
      send(ws, awarenessMessage([]));
      return;
    }
    // The whole message decoded first: one that does not decode changes
    // nothing.
    const decoder = decoding.createDecoder(update);
    const entries: AwarenessEntry[] = [];
    const count = decoding.readVarUint(decoder);
    for (let i = 0; i < count; i++) {
      entries.push({
        clientID: decoding.readVarUint(decoder),
        clock: decoding.readVarUint(decoder),
        state: decoding.readVarString(decoder),
      });
    }
    let clock = attachment.clock;
    const relayed: AwarenessEntry[] = [];
    const echoed: AwarenessEntry[] = [];
    for (const entry of entries) {
      const state =
        entry.clientID === clientID && entry.state.length <= MAX_PRESENCE_LENGTH
          ? withName(entry.state, session.name)
          : null;
      if (state === null) {
        // Another client's, one too large to relay to everyone, or a state
        // the other clients could not parse.
        continue;
      }
      clock = Math.max(Date.now(), clock + 1);
      // The others see the user's own name, whatever the page sent.
      const sent: AwarenessEntry = {clientID, clock, state};
      relayed.push(sent);
      echoed.push(entry);
      if (state === 'null') {
        this.presence.delete(clientID);
        this.renewedAt.delete(clientID);
      } else {
        this.presence.set(clientID, sent);
        this.renewedAt.set(clientID, Date.now());
      }
    }
    if (relayed.length === 0) {
      if (entries.some(entry => entry.clientID === clientID)) {
        // A renewal the room drops is still one: the socket is alive (see
        // clientTaken).
        ws.serializeAttachment({
          ...attachment,
          renewed: Date.now(),
        } satisfies Attachment);
      }
      // Nothing to relay: still an answer, which @y/websocket takes as the
      // sign of a live connection.
      send(ws, awarenessMessage([]));
      return;
    }
    ws.serializeAttachment({
      ...attachment,
      clock,
      renewed: Date.now(),
    } satisfies Attachment);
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

/**
 * A WebSocket closed at once with `code`: a page sees the code, where a
 * refused upgrade is a failed connection that @y/websocket retries forever.
 */
function closedWebSocket(code: number, reason: string): WorkersResponse {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return response(null, {status: 101, webSocket: pair[0]});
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

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}

/**
 * Whether `doc` lacks something it has been given edits on top of: Yjs keeps
 * those apart until it comes, or integrates them past a gap in their
 * client's clocks.
 */
function holdsBack(doc: YDoc): boolean {
  const {pendingDs, pendingStructs, skips} = doc.store;
  return pendingStructs !== null || pendingDs !== null || !skips.isEmpty();
}

/** What the room admits pages by, to compare before and after an update. */
function gateOf(room: YRoomDescription): string {
  return JSON.stringify([
    room.generation,
    room.layouts,
    room.requires,
    room.unreadable,
  ]);
}

/** The roots of ROOTS that `doc` has: not those of fields added since. */
function presentRoots(doc: YDoc): string[] {
  return ROOTS.filter(root => {
    const type = doc.get(root);
    return type.length > 0 || Object.keys(type.getAttrs()).length > 0;
  });
}

/**
 * Applies `update` to `doc` and returns the names of the roots it wrote to
 * (null for a write whose place is gone: content deleted and collected), and
 * the client ids of the items it added.
 */
function applyAndList(
  doc: YDoc,
  update: Uint8Array,
): {
  clients: Set<number>;
  deleted: IdSet;
  inserted: IdSet;
  roots: Set<string | null>;
} {
  const inserted: IdSet[] = [];
  const deleted: IdSet[] = [];
  const clients = new Set<number>();
  const roots = new Set<string | null>();
  const list = (transaction: Transaction) => {
    inserted.push(transaction.insertSet);
    deleted.push(transaction.deleteSet);
    transaction.insertSet.clients.forEach((_ranges, client) => {
      clients.add(client);
    });
    // Every item, not only the types Yjs reports as changed: it leaves out
    // those inside deleted content.
    for (const ids of [transaction.insertSet, transaction.deleteSet]) {
      iterateStructsByIdSet(transaction, ids, struct => {
        roots.add(struct instanceof Item ? rootOf(struct) : null);
      });
    }
  };
  doc.on('afterTransaction', list);
  try {
    applyUpdate(doc, update, CLIENT);
  } finally {
    doc.off('afterTransaction', list);
  }
  return {
    clients,
    deleted: mergeIdSets(deleted),
    inserted: mergeIdSets(inserted),
    roots,
  };
}

function rootOf(item: Item): string | null {
  let {parent} = item;
  while (parent instanceof YNode && parent._item !== null) {
    parent = parent._item.parent;
  }
  return parent instanceof YNode ? findRootTypeKey(parent) : null;
}

/** Why a connection may not join the room (null: it may). */
function refusalOf(
  room: YRoomDescription,
  handshake: YSessionHandshake | null,
): {code: number; reason: string} | null {
  const verdict = checkYSession(room, handshake);
  switch (verdict.verdict) {
    case 'admit':
      break;
    case 'bootstrap':
      // A page without edits of its own. Its document must be a new one:
      // one made against another generation is opened again.
      if (handshake !== null && handshake.generation !== null) {
        return {code: CLOSE_CODES.stale, reason: 'Open the record again'};
      }
      break;
    case 'stale':
      return {code: CLOSE_CODES.stale, reason: 'Hand your edits off'};
    case 'refuse-layout':
      return {code: CLOSE_CODES.refuseLayout, reason: 'Reload the page'};
    default:
      // No handshake, on a room that needs one: this example captures no
      // legacy session.
      return {code: CLOSE_CODES.badMessage, reason: 'Handshake required'};
  }
  return null;
}

/**
 * An awareness state with its `name` set to the user's, or null when it is
 * not JSON. A state that is not an object (`null`, a removal) is kept.
 */
function withName(state: string, name: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(state);
  } catch {
    return null;
  }
  // An object (with the user's name), or null (the client left): nothing
  // else is a presence state.
  return value === null
    ? 'null'
    : typeof value === 'object' && !Array.isArray(value)
      ? JSON.stringify({...value, name})
      : null;
}

/** The session the Worker passed (see SESSION_HEADER), or null. */
function parseSession(header: string | null): Session | null {
  try {
    const value: unknown =
      header === null ? null : JSON.parse(decodeURIComponent(header));
    if (typeof value === 'object' && value !== null) {
      const {id, name, role} = value as Record<string, unknown>;
      if (typeof id === 'string' && typeof name === 'string' && isRole(role)) {
        return {id, name, role};
      }
    }
  } catch {
    // Not JSON.
  }
  return null;
}

/** The `client` parameter: a Yjs client id (unsigned, up to 2^53), or null. */
function parseClientID(client: string | null): number | null {
  return client !== null &&
    /^\d{1,16}$/.test(client) &&
    Number.isSafeInteger(Number(client))
    ? Number(client)
    : null;
}

/**
 * The `handshake` parameter, as JSON: null without one. Its shape is
 * checkYSession's to judge (a malformed one is refused there).
 */
function parseHandshake(value: string | null): YSessionHandshake | null {
  if (value === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Not JSON.
  }
  // A malformed one (not an object) is not the same as none.
  return typeof parsed === 'object' && parsed !== null
    ? (parsed as YSessionHandshake)
    : ({} as YSessionHandshake);
}

/** A page's recovery upload, checked and decoded; null if it is not one. */
function checkUpload(value: unknown): {
  replica: string;
  generation: string | null;
  layouts: readonly [number, number];
  schemaVersion: number;
  snapshot: Uint8Array;
  clients: number[];
  fields: RecoveryUpload['fields'];
} | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const upload = value as Partial<Record<keyof RecoveryUpload, unknown>>;
  const {
    replica,
    generation,
    layouts,
    schemaVersion,
    snapshot,
    clients,
    fields,
  } = upload;
  const layout = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 1;
  if (
    typeof replica !== 'string' ||
    replica.length === 0 ||
    replica.length > 100 ||
    !(generation === null || typeof generation === 'string') ||
    !Array.isArray(layouts) ||
    layouts.length !== 2 ||
    !layouts.every(layout) ||
    !layout(schemaVersion) ||
    typeof snapshot !== 'string' ||
    !Array.isArray(clients) ||
    !clients.every(c => Number.isSafeInteger(c) && (c as number) >= 0) ||
    !Array.isArray(fields) ||
    // Each field once, as the page's release defines them (which may be
    // another than the room's).
    fields.length > MAX_UPLOAD_FIELDS ||
    !fields.every(
      (field: unknown) =>
        typeof field === 'object' &&
        field !== null &&
        typeof (field as {root: unknown}).root === 'string' &&
        (field as {root: string}).root.length <= 100 &&
        (field as {json: unknown}).json !== undefined &&
        typeof (field as {text: unknown}).text === 'string' &&
        typeof (field as {differs: unknown}).differs === 'boolean',
    ) ||
    new Set(fields.map((field: {root: string}) => field.root)).size !==
      fields.length
  ) {
    return null;
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(snapshot), c => c.charCodeAt(0));
  } catch {
    return null;
  }
  return {
    clients: clients as number[],
    fields: fields as RecoveryUpload['fields'],
    generation,
    layouts: layouts as [number, number],
    replica,
    schemaVersion: schemaVersion as number,
    snapshot: bytes,
  };
}

/** `state` in copies of at most CHUNK_BYTES, for BLOB rows. */
function chunked(state: Uint8Array): ArrayBuffer[] {
  const chunks: ArrayBuffer[] = [];
  for (let i = 0; i * CHUNK_BYTES < state.byteLength; i++) {
    chunks.push(copy(state.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
  }
  return chunks;
}
