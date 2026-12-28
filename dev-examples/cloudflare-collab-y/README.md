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
- **The server decides which edits it accepts.** Each user has a role (every
  field, notes only, or read only), and fields have rules (a name is one line
  of at most 100 characters). The rules are in one file
  (`src/shared/policy.ts`), and the room applies them to every edit before it
  stores it or sends it on, whatever client sent it. See
  [Accepting edits](#accepting-edits).
- **Sign-in is a name and a role.** The page asks for both, and the Worker
  trusts the answer: it keeps it in a signed cookie (for 30 days), and every route but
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
sign in with two names, create a record, and edit it in both. Sign in as a
contributor or a viewer to see fields you may not change. Local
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
  it lacks in one message. The room refuses edits that take a record past
  4 MiB (`MAX_RECORD_BYTES`), well below that: split large content across
  several records.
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
  its generation and its session (message types 100 and 101, after its first
  sync step). The page shows as editable what that session's role may change,
  also after it reconnects as someone else, and the generation is what it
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

## Accepting edits

For every update a socket sends, the room (`RecordRoom.checkEdit`):

1. applies it to its document in memory, and lists the fields it wrote to, from
   the items it inserted and deleted;
2. checks that the sender's role may change each of them (`mayEdit`);
3. checks that the items it adds are under the sender's own Yjs client ids. An
   id belongs to the user who first connects or writes with it: Yjs drops an
   item whose number it already has, so a user who wrote under another's id
   could make the room drop that one's next edits. The room keeps a short row
   for each id, one more whenever someone who may edit opens the record;
4. checks that the document stays below 4 MiB, so that no one can make a record
   too large to open (past it, an update may only delete);
5. reads each changed field headlessly (`readYState`), which fails if the
   editors would open it read only (a node type they do not know, a stored form
   they cannot read, a newer schema version), and checks the text against the
   field's rules (`refusalOfContent`).

Only then is the update stored and sent on. Otherwise the room drops its copy
of the document, loads it again from storage, and closes the sender's socket
alone: with 4422 and a reason for a role or a rule, with 4400 for an update no
page sends.

- **A page rarely meets a refusal.** It shows the fields its user may not
  change read only, and cuts what is typed past a limit. That is for the user's
  sake: the room does not rely on it. A refusal still reaches an honest page
  when two users' edits each keep a rule and break it together, such as
  two offline pages that each add 60 characters to a name, or an undo that
  brings text back where another user has used its room.
- **It checks against this release.** An update can leave something today's
  editors ignore, such as the record of a node type they do not have, that a
  later release would trip over. An app whose users write their own clients
  should list what it allows instead.
- **A refused edit is taken out of the sender's page alone.** Yjs cannot take an
  edit back out of a document, and an edit that undoes it would reach everyone.
  So the room tells the sender which edit it refused (message type 102: the Yjs
  ids it inserted and deleted, and the field that broke a rule). The page loads
  the record again in a new document, merges its old one with that in a scratch
  document, undoes the refused edit there, and makes what then differs from the
  record again, as new edits (`src/client/refused.ts`). Until it has synced, the
  fields stay on screen, read only. Nobody else is sent the refused edit or its
  undo. The page shows the reason, and the refused field's text as it was.
  - Only the refused field's part of an update is undone. After working offline a
    page sends all its edits as one update: what it wrote in other fields is
    kept, what it wrote in that one is not.
  - What is made again is checked again, and taken out in turn if it breaks a
    rule too.
  - The page starts a new undo history.
  - A page that connects again as another user, or after a migration, cannot make
    its edits again: it shows them as text to copy.
- **A field can end up breaking a rule** that was added after it was written.
  A rule accepts an edit that does not make it worse, or nobody could repair
  the field.
- **What it costs.** The room reads each changed field whole on every update,
  about one per keystroke. From the keystroke to the room's answer took 6 ms
  with 10 KB of text in the field and 25 ms with 200 KB, in local `workerd`; a
  Durable Object handles one update at a time. For long fields with many
  writers, check roles on every update, and content less often (when an editor
  publishes, say).

This decides whether an edit enters the shared document at all. Where people
review changes after they are made, use
[suggestions](../../packages/lexical-website/docs/collaboration/suggestions.md), or publish a
copy of the record that only some roles may update.

## What a production server adds

- **Authentication.** The name prompt (`src/worker/session.ts`) stands in for
  a real sign-in: put yours there. The rest of the example needs only a
  session's id, display name and role. A real app looks the role up, for each
  record, rather than ask for it, and checks whether the user may open the
  record: here every signed-in user opens every record. A socket keeps the
  role it connected with, so close a user's sockets when it changes. The
  Worker takes only requests whose `Origin` is the URL it sees, so a proxy or
  tunnel that changes the host or scheme needs it to compare against the
  public origin instead. Nor does anything limit how many records an
  editor creates: a real app rate-limits that.
- **Server-side edits.** An import, an integration or an agent can edit a record
  inside its room with `editYState` from `@lexical/y/headless`, applying the
  returned update to the room's document, which stores it and sends it to the
  clients.
- **Backups.** SQLite storage keeps 30 days of point-in-time recovery for each
  Durable Object.
