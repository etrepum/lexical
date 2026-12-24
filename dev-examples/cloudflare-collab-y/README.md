# Lexical collaboration on Cloudflare

A records app (the shape of a CMS or CRM) whose rich-text fields are edited
collaboratively with `@lexical/y` (Yjs 14), served by a Cloudflare Worker:

- **One Durable Object per record** (`src/worker/RecordRoom.ts`) relays the
  record's Yjs updates between its WebSockets, in the y-websocket protocol, and
  stores the document in its own SQLite database.
- **One Yjs document per record, one root per field.** The page binds an editor
  to each field's root (`src/shared/fields.ts`), so a record is one
  WebSocket to one Durable Object, whatever its number of fields.
- **D1 holds an index, not the documents.** Within a few seconds of a change,
  the record's Durable Object reads its fields headlessly (`readYState`) and
  writes the record's name and a text summary (the first 200 characters of
  its description) to D1, which the list page searches. Its "changed" time
  is that write's, so a record a migration rewrote (below) moves up too.
- **Sign-in is a name.** The page asks who you are, and the Worker trusts the
  answer: it keeps it in a signed cookie (for 30 days), and every route but
  sign-in needs one. Signing out ends that tab's connections; another tab's
  stay open until they reconnect. Each field shows the other users' cursors
  and selections, labelled with their names.
- **Stored documents are migrated, and no edit is lost.** Every connection
  carries `@lexical/y`'s handshake. When a later release can no longer read a
  stored document's layout, the room migrates it as it loads it, and every
  page open at the time hands its own edits to the room as a recovery record
  before it opens the record again.

## Running

From the repository root:

```sh
pnpm install
pnpm -C dev-examples/cloudflare-collab-y dev
```

`dev` copies `.dev.vars.example` (the secret that signs the session cookie,
for local use only) to `.dev.vars` if there is none, applies the D1 migrations
to a local database, then starts Vite with the Cloudflare plugin, which runs
the Worker and its Durable Objects in `workerd` beside the page. Open the
printed URL in two browsers (or a private window: the session is a cookie),
sign in with two names, create a record, and edit it in both. Local
`workerd` delivers a close that a room sends to a socket other than the one
whose message it is handling several seconds late
([workers-sdk#17191](https://github.com/cloudflare/workers-sdk/issues/17191)),
so a page closed after a migration, or after another session took its client
id, reacts late in development.

To deploy, create the database (`wrangler d1 create lexical-collab-y`), put its
id in `wrangler.jsonc`, set a long random signing secret
(`wrangler secret put SESSION_SECRET`), build the monorepo (`pnpm run build-prod` at the
root: a production build of the example uses the packages' `dist`), and run
`pnpm run deploy` here. Durable Objects with SQLite
storage are available on the Workers Free plan.

## How a room stores its document

- Every update a client sends is appended to the room's `updates` table before
  it is sent on to the other clients: a Durable Object holds its outgoing
  messages until its writes are durable, so no client sees an update the room
  could lose.
- Once the log reaches 500 updates or 1 MiB, and when the last client leaves,
  the room writes the whole document to `snapshot` and clears the log, in one
  transaction. The snapshot is split into 1 MiB rows, below SQLite storage's
  row limit, and an update larger than a row is stored by writing a snapshot.
  A record's size is bounded by the room instead: it holds the whole document
  in memory (128 MB per isolate), receives a client's first sync in one
  WebSocket message (32 MiB at most), and sends a connecting client everything
  it lacks in one message. Keep records well below that, or split large
  content across several records.
- An update that depends on one the room does not have is refused (4400)
  rather than kept for later. A page never sends one: its answer to the
  room's first sync step holds everything the room lacks, and the room
  ignores the updates it gets on a connection before that answer. In turn it
  sends a connection no changes before it has answered its first sync step.
- The sockets are hibernatable (`ctx.acceptWebSocket`): an idle room leaves
  memory while its clients stay connected. A wake reads only the room's id and
  flags, and the document (the snapshot and the log, merged with
  `createYDoc`) is loaded when a connection, a sync message or the index needs
  it, so presence renewals every 15 seconds do not reload it.
- Nothing in the room starts a timer, which would keep it awake, so presence
  (awareness) is relayed without y-protocols' `Awareness` class. The page
  names its awareness client in the WebSocket URL (`client`), and the room
  takes from each socket only that client's state, sends it on at a clock it
  picks (the current time in milliseconds), and removes the client when its
  socket closes. A client that reconnects so shows again at once, although it
  never saw its removal.
- The page's presence state is its user's name, a color and each field's
  selection (`collab.getCursor()`); the others' are drawn over each editor by
  resolving them with `collab.binding.$resolveCursor` and
  `createDOMRange` from `@lexical/selection`. The room sets the `name` of every
  state to the socket's user's, whatever the page sent, and a client id is
  one session's at a time, so no page can speak for, or remove, another
  user's presence: the room refuses (4403) another session's socket that
  names it, unless its holder sent no state for 3 minutes (a half-open
  connection, most often the same user's page signed in again), which is
  closed (4403) instead. A page refused or closed so connects again with a
  new client id, keeping its document and unsent edits.
- New records are seeded by their room (`seedYState`) when the Worker creates
  them, so two clients that open a new record at once never each write their
  own initial content. A room that was never created refuses connections, and
  stores nothing, so a stale link does not create a record.
- Every update a client sends goes back to it whole once stored, including
  any part the room already had: `@y/websocket` counts its own update as
  stored once the server sends it back. As with the reference `y-websocket` server, an update
  stored just before its socket dropped is not sent back after the client
  reconnects, so its sync status can stay unconfirmed until the page reloads.

## The handshake and migrations

This follows "Migrating stored documents" in the `@lexical/y` server docs. A
Durable Object handles one event at a time, which makes the migration's
barrier and compare-and-set simple.

- Every room has an incarnation, made when the record is created (a record
  created before rooms had one gets one on its next wake, marked inherited).
  With the roots' migration records, it makes the room's generation
  (`getYGeneration`).
- The page sends its handshake in the WebSocket URL (`handshake`, JSON): the
  generation its document was made against (none for a new one), whether it
  holds edits of its own, and the layouts its release reads. The room judges
  it with `checkYSession` before it syncs anything, and sends an admitted page
  its generation (message type 100, after its first sync step), which the page
  presents when it reconnects. An update that would change what the room
  judges pages by (its generation, layouts or required features), or record a
  schema version newer than the release's, is refused (4400): it would shut
  every page out, or make its editors read only. The other verdicts close the
  socket at once, with a code `@y/websocket` does not reconnect after
  (`src/shared/protocol.ts`): 4409 for a page whose document was made against
  another generation, 4426 for a release that cannot read the room (the page
  asks to be reloaded), 4400 for no handshake where one is needed. A
  connection without a session is closed with 4401 by the Worker: the page
  keeps its edits and offers to reconnect once its user signed in again.
  The provider's BroadcastChannel is off (`disableBc`): tabs that shared it
  would sync with one another past the handshake.
- When the room loads a document whose lowest layout is below `MIN_LAYOUT`, it
  runs `prepareYRoom` and stores, in one transaction, the migrated document,
  the stored one as the base of its generation (`bases`), and any edits the
  migration held back as a `pending` recovery record. It then closes every
  open socket with 4409, and drops the message under way, if any. A refused
  migration stores nothing: the room stays as it is, every connection fails
  (1011, logged) until a release that can migrate it.
- A page closed with 4409 freezes its editors (`collab.freeze()`). If it holds
  edits of its own, it uploads them (`POST /api/records/<id>/recovery`); the
  room stores them as a `handoff` record (`createYQuarantineRecord`) and
  returns its acknowledgement, which the page checks names this room, its
  replica and its generation before it drops them. Until then it uploads the
  same bytes again, also once the user has left the record, and asks before
  the tab closes; an upload the Worker refuses shows the edits as text to
  copy. It names its author, and the Worker takes it only from a session of
  that name, not from whoever signed in on the page since. The upload is capped at 8 MiB, which the room parses beside its own
  document well within a Durable Object's 128 MB of memory; as it holds the
  document and each field's JSON and text, a record over about 1.5 MiB of
  text cannot hand edits off. Then
  the page opens the record again in a new document. The record page lists,
  under "Recovered edits", the records that hold something the stored base
  lacks, as text to copy back (the start of a long one, and the rest on
  request). A page hands off whenever it wrote, also
  what the room already has: such an upload is acknowledged, and not kept. Edits a migration held back are listed too,
  but kept in the layout they were stored in, which this page does not
  read: an app exports them (`sourceView`) to recover them.
- Bases and recovery records are kept for good (at most 20 handoff records
  from one session in a room, and 200 in all: anyone can sign in, so that is
  what bounds a room's storage, and a user who signs in many times can fill
  it). An app prunes them once it no longer needs them (a base only serves to judge whether a record holds
  anything new).

## What a production server adds

- **Authentication.** The name prompt (`src/worker/session.ts`) stands in for
  a real sign-in: put yours there. The rest of the example needs only a
  session's id and display name. This is also where an app checks whether the
  user may open a record: here every signed-in user opens every record. The
  Worker takes only requests whose `Origin` is the URL it sees, so a proxy or
  tunnel that changes the host or scheme needs it to compare against the
  public origin instead. Nor does anything limit how many records a user
  creates: a real app rate-limits that, or lets only some users create.
- **Validation.** A signed-in user is trusted with a record's content: a
  client other than the page can write what no editor makes, such as a stored
  node kind that turns a field read only, as it can delete everything. Where
  users are not trusted that far, apply an update to a copy of the document
  first and read it with `readYState` (`@lexical/y/headless`).
- **Server-side edits.** An import, an integration or an agent can edit a record
  inside its room with `editYState` from `@lexical/y/headless`, applying the
  returned update to the room's document, which stores it and sends it to the
  clients.
- **Backups.** SQLite storage keeps 30 days of point-in-time recovery for each
  Durable Object.
