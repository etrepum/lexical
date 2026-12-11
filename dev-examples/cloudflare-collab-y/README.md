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
  its description) to D1, which the list page searches.

## Running

From the repository root:

```sh
pnpm install
pnpm -C dev-examples/cloudflare-collab-y dev
```

`dev` applies the D1 migrations to a local database, then starts Vite with the
Cloudflare plugin, which runs the Worker and its Durable Objects in `workerd`
beside the page. Open the printed URL in two windows, create a record, and edit
it in both.

To deploy, create the database (`wrangler d1 create lexical-collab-y`), put its
id in `wrangler.jsonc`, build the monorepo (`pnpm run build-prod` at the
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
- An update a client sends is stored as received, so that a part Yjs holds
  back (it depends on an update the room does not have yet) is stored too.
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
  The page itself shows no presence yet (no names or cursors): it sends an
  empty state, so the relay has something to carry. An app sets its user's
  state on the `Awareness` it gives the provider and renders the others'.
- New records are seeded by their room (`seedYState`) when the Worker creates
  them, so two clients that open a new record at once never each write their
  own initial content. A room that was never created refuses connections, and
  stores nothing, so a stale link does not create a record.
- Every update a client sends goes back to it whole once stored, including
  any part the room already had: `@y/websocket` counts its own update as
  stored once the server sends it back. As with the reference `y-websocket` server, an update
  stored just before its socket dropped is not sent back after the client
  reconnects, so its sync status can stay unconfirmed until the page reloads.

## What a production server adds

- **Authentication.** `src/worker/index.ts` lets anyone open any record. Check
  the user's session there, before the request reaches the room. Browsers send
  no custom headers with a WebSocket, so use a cookie or a token in the URL
  (`WebsocketProvider`'s `params`). The room also takes the page's `client`
  parameter on trust: a socket that names another client's id can remove that
  client's presence when it closes. Tie the id to the session, or refuse an id
  another session's socket holds.
- **Layout migrations.** This room checks no handshake and migrates nothing, so
  a document stored at a layout below the floor of a later `@lexical/y`
  release opens read only (`layout-older`). A server that migrates stored
  documents checks each client's handshake (`collab.handshake(generation)`)
  and runs `prepareYRoom` when it loads a room: see "Migrating stored
  documents" in the `@lexical/y` server docs. A Durable Object handles one
  event at a time, which makes the migration's barrier and compare-and-set
  simple.
- **Server-side edits.** An import, an integration or an agent can edit a record
  inside its room with `editYState` from `@lexical/y/headless`, applying the
  returned update to the room's document, which stores it and sends it to the
  clients.
- **Backups.** SQLite storage keeps 30 days of point-in-time recovery for each
  Durable Object.
