/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The page: a list of records (#/) and a record's editors (#/records/<id>),
// once the user has signed in with a name. A record's fields are Lexical
// editors bound with @lexical/y to the roots of one Yjs document, which one
// @y/websocket provider syncs with the record's Durable Object. Each field
// shows where the other users' cursors are.

import {
  buildEditorFromExtensions,
  getExtensionDependencyFromEditor,
} from '@lexical/extension';
import {createDOMRange, createRectsFromDOMRange} from '@lexical/selection';
import {
  createYDoc,
  parseYGeneration,
  yCollab,
  type YCollabBinding,
  YCollabExtension,
  type YCursor,
  type YGeneration,
  type YHandshake,
  type YStatus,
} from '@lexical/y';
import {Awareness} from '@y/protocols/awareness';
import {WebsocketProvider} from '@y/websocket';
import {decodeIdSet, encodeStateAsUpdate} from '@y/y';
import {
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTabNode,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  defineExtension,
  INSERT_LINE_BREAK_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  KEY_ENTER_COMMAND,
  type LexicalEditor,
  type LexicalEditorWithDispose,
  type LexicalNode,
  LineBreakNode,
  mergeRegister,
  type PointType,
  RootNode,
} from 'lexical';
import * as decoding from 'lib0/decoding';

import {
  type FieldDefinition,
  FIELDS,
  isRecordId,
  type RecordSummary,
  SCHEMA_VERSION,
  type Session,
  SESSION_NAME_LENGTH,
} from '../shared/fields';
import {mayCreate, mayEdit, type Role, ROLES} from '../shared/policy';
import {
  CLOSE_CODES,
  MESSAGE_GENERATION,
  MESSAGE_REFUSED,
  MESSAGE_SESSION,
  type RecoveryEntry,
  type RecoveryUpload,
} from '../shared/protocol';
import {
  $changeTo,
  $getCaretFromEnd,
  $selectFromEnd,
  mergeWithoutRefused,
  type Refused,
} from './refused';

/**
 * The generation of material made against none (UNKNOWN_GENERATION on
 * @lexical/y/server, which the page does not load: it carries the
 * server's migrations).
 */
const UNKNOWN_GENERATION = 'unknown';

/** The statuses that refuse a recovery upload for good. */
const REFUSALS = new Set([400, 403, 404, 405, 409, 413, 507]);

/** A recovery upload the Worker refused (see REFUSALS): not tried again. */
class RefusedUpload extends Error {}
/** A recovery upload without its author's session: tried again with one. */
class SignedOutUpload extends Error {}

/** Whether the open record holds edits the room has not confirmed. */
let hasUnsentEdits = (): boolean => false;

/** After how many failed uploads a handoff the user left is shown apart. */
const NOTICE_AFTER_ATTEMPTS = 3;

/** Handoffs not acknowledged yet: leaving the page would lose them. */
let pendingHandoffs = 0;
window.addEventListener('beforeunload', event => {
  if (pendingHandoffs > 0 || hasUnsentEdits()) {
    event.preventDefault();
    // What older browsers need to ask.
    event.returnValue = '';
  }
});

/** A message outside any view, with field texts to copy. */
function showNotice(
  message: string,
  fields: readonly {readonly root: string; readonly text: string}[],
): void {
  const dismiss = h('button', {textContent: 'Dismiss', type: 'button'});
  const notice = h(
    'section',
    {className: 'notice'},
    h('p', {textContent: message}),
    ...fields.map(field =>
      h(
        'div',
        {},
        h('strong', {textContent: labelOf(field.root)}),
        h('pre', {textContent: field.text}),
      ),
    ),
    dismiss,
  );
  dismiss.addEventListener('click', () => notice.remove());
  document.getElementById('notices')!.append(notice);
}

const app = document.getElementById('app')!;
const account = document.getElementById('account')!;
let teardown: (() => void) | null = null;
/** The signed-in user, or null until they sign in. */
let currentSession: Session | null = null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

/** The route shown (see route). */
let shownHash = window.location.hash;

/** Whether the user agrees to leave edits the room has not confirmed. */
function mayLeave(): boolean {
  return (
    !hasUnsentEdits() ||
    window.confirm('Some of your edits are not saved yet. Leave anyway?')
  );
}

function route(): void {
  if (window.location.hash !== shownHash && !mayLeave()) {
    // Back to the record, without another hashchange. The record's entry is
    // then in the history twice: harmless, where undoing a Back or a link
    // apart would not be simple.
    window.history.replaceState(null, '', shownHash || '#/');
    return;
  }
  shownHash = window.location.hash;
  if (teardown !== null) {
    teardown();
    teardown = null;
  }
  app.replaceChildren();
  if (currentSession === null) {
    showSignIn();
    return;
  }
  const match = /^#\/records\/([^/]+)$/.exec(window.location.hash);
  teardown =
    match !== null && isRecordId(match[1]) ? showRecord(match[1]) : showList();
}

// Signing in ----------------------------------------------------------------

/**
 * fetch(), for the Worker's API where nothing is lost by leaving the page: a
 * 401 means the session is gone (signed out in another tab, expired, or the
 * secret changed), so the page asks for a name again. An open record's own
 * requests use fetch(): signing out there would drop its editors.
 */
async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status === 401 && currentSession !== null) {
    signedIn(null);
  }
  return response;
}

function signedIn(session: Session | null): void {
  showAccount(session);
  route();
}

/** Shows who is signed in, leaving the page as it is. */
function showAccount(session: Session | null): void {
  currentSession = session;
  account.replaceChildren();
  if (session !== null) {
    const signOut = h('button', {textContent: 'Sign out', type: 'button'});
    signOut.addEventListener('click', () => {
      if (
        pendingHandoffs > 0 && !hasUnsentEdits()
          ? !window.confirm(
              `Some of your edits are not saved yet: they will be once ${session.name} signs in again, if this page stays open. Sign out anyway?`,
            )
          : !mayLeave()
      ) {
        return;
      }
      fetch('/api/session', {method: 'DELETE'})
        .then(response => {
          if (!response.ok) {
            throw new Error(`${response.status} ${response.statusText}`);
          }
          signedIn(null);
        })
        .catch(error => console.error('Not signed out:', error));
    });
    account.append(`Signed in as ${session.name} (${session.role}) `, signOut);
  }
}

function showSignIn(): void {
  const name = h('input', {
    autocomplete: 'name',
    maxLength: SESSION_NAME_LENGTH,
    placeholder: 'Your name',
    required: true,
  });
  const role = h(
    'select',
    {ariaLabel: 'Role'},
    ...ROLES.map(one => h('option', {textContent: one.label, value: one.role})),
  );
  const error = h('p', {className: 'error'});
  const form = h(
    'form',
    {className: 'sign-in'},
    h('h1', {textContent: 'Who are you?'}),
    h('p', {
      textContent:
        'Your name is shown to the others beside your cursor, and your role decides what the server lets you change. There is no password: this demo trusts both.',
    }),
    h(
      'div',
      {className: 'toolbar'},
      name,
      role,
      h('button', {textContent: 'Continue', type: 'submit'}),
    ),
    error,
  );
  form.addEventListener('submit', event => {
    event.preventDefault();
    fetch('/api/session', {
      body: JSON.stringify({name: name.value, role: role.value}),
      headers: {'Content-Type': 'application/json'},
      method: 'POST',
    })
      .then(async response => {
        if (!response.ok) {
          throw new Error(await response.text());
        }
        signedIn(await response.json());
      })
      .catch(reason => {
        error.textContent = `Could not sign in: ${String(reason)}`;
      });
  });
  app.append(form);
  name.focus();
}

// The list ------------------------------------------------------------------

function showList(): () => void {
  const search = h('input', {
    placeholder: 'Search names and summaries',
    type: 'search',
  });
  const create = h('button', {
    hidden: currentSession === null || !mayCreate(currentSession.role),
    textContent: 'New record',
    type: 'button',
  });
  const rows = h('tbody');
  const error = h('p', {className: 'error'});
  app.append(
    h('h1', {textContent: 'Records'}),
    h('div', {className: 'toolbar'}, search, create),
    error,
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          h('th', {textContent: 'Name'}),
          h('th', {textContent: 'Description'}),
          h('th', {textContent: 'Changed'}),
        ),
      ),
      rows,
    ),
  );
  const controller = new AbortController();
  const showFailure = (what: string) => (reason: unknown) => {
    if (!isAbort(reason)) {
      error.textContent = `Could not ${what}: ${String(reason)}`;
    }
  };
  let request = 0;
  const load = async () => {
    const current = ++request;
    const response = await apiFetch(
      `/api/records?q=${encodeURIComponent(search.value)}`,
      {signal: controller.signal},
    );
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }
    const records: RecordSummary[] = await response.json();
    if (current !== request) {
      return;
    }
    error.textContent = '';
    rows.replaceChildren(
      ...records.map(record =>
        h(
          'tr',
          {},
          h(
            'td',
            {},
            h('a', {
              href: `#/records/${record.id}`,
              textContent: record.name || 'Untitled',
            }),
          ),
          h('td', {textContent: record.summary}),
          h('td', {
            textContent: new Date(record.updatedAt).toLocaleString(),
          }),
        ),
      ),
    );
  };
  const loadList = () => {
    const current = request + 1;
    load().catch(reason => {
      // Only the latest search's failure is shown.
      if (current === request) {
        showFailure('load the records')(reason);
      }
    });
  };
  // Searched once typing pauses, not on every keystroke.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener(
    'input',
    () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadList, 250);
    },
    {signal: controller.signal},
  );
  controller.signal.addEventListener('abort', () => clearTimeout(searchTimer));
  create.addEventListener(
    'click',
    () => {
      create.disabled = true;
      apiFetch('/api/records', {method: 'POST', signal: controller.signal})
        .then(async response => {
          if (!response.ok) {
            throw new Error(`${response.status} ${response.statusText}`);
          }
          const {id}: {id: string} = await response.json();
          window.location.hash = `#/records/${id}`;
        })
        .catch(showFailure('create a record'))
        .finally(() => {
          create.disabled = false;
        });
    },
    {signal: controller.signal},
  );
  loadList();
  return () => controller.abort();
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

// A record ------------------------------------------------------------------

function showRecord(id: string): () => void {
  const controller = new AbortController();
  let close: (() => void) | null = null;
  // The room refuses a connection to a record that was never created: ask
  // first, so a stale link says so instead of retrying the connection.
  apiFetch(`/api/records/${id}`, {signal: controller.signal})
    .then(response => {
      if (controller.signal.aborted) {
        // Left (or signed out by apiFetch) meanwhile.
        return;
      }
      if (response.ok) {
        close = openRecord(id);
      } else {
        showError(
          response.status === 404
            ? 'No such record.'
            : `Could not open the record (${response.status}).`,
        );
      }
    })
    .catch(error => {
      if (!isAbort(error)) {
        showError(`Could not open the record (${String(error)}).`);
      }
    });
  return () => {
    controller.abort();
    if (close !== null) {
      close();
    }
  };
}

function showError(message: string): void {
  app.append(
    h('p', {className: 'error', textContent: message}),
    h('a', {href: '#/', textContent: '← Records'}),
  );
}

/** A remote user's presence, as their page sets it (see connectRecord). */
interface PresenceState {
  readonly name?: unknown;
  readonly color?: unknown;
  readonly cursors?: unknown;
}

/**
 * The record page: a toolbar, the fields' editors and the recovered edits.
 * The editors are made again, on a new document, when the room was
 * migrated under them (see connectRecord).
 */
function openRecord(id: string): () => void {
  const connection = h('span', {className: 'connection'});
  const people = h('span', {className: 'people'});
  const fields = h('div');
  const recovered = h('section', {className: 'recovered'});
  app.append(
    h(
      'div',
      {className: 'toolbar'},
      h('a', {href: '#/', textContent: '← Records'}),
      people,
      connection,
    ),
    fields,
    recovered,
  );
  const controller = new AbortController();
  let request = 0;
  const loadRecovered = () => {
    const current = ++request;
    fetch(`/api/records/${id}/recovery`, {signal: controller.signal})
      .then(async response => {
        // Only the latest answer is shown.
        if (response.ok && current === request) {
          showRecovered(recovered, id, await response.json());
        }
      })
      .catch(error => {
        if (!isAbort(error)) {
          console.warn('Recovered edits not loaded:', error);
        }
      });
  };
  loadRecovered();
  const view = {connection, fields, people};
  let disconnect = connectRecord(id, view, reopen, null);
  function reopen(carried: CarriedEdits | null) {
    if (carried === null) {
      disconnect();
    }
    disconnect = connectRecord(id, view, reopen, carried);
    loadRecovered();
  }
  return () => {
    controller.abort();
    disconnect();
  };
}

function showRecovered(
  section: HTMLElement,
  id: string,
  entries: readonly RecoveryEntry[],
): void {
  section.replaceChildren();
  if (entries.length === 0) {
    return;
  }
  section.append(
    h('h2', {textContent: 'Recovered edits'}),
    h('p', {
      className: 'hint',
      textContent:
        'Edits the server could not merge, kept as they were. Copy what you need back into the record.',
    }),
    ...entries.map(entry =>
      h(
        'article',
        {},
        h('h3', {
          textContent: `${
            entry.kind === 'handoff'
              ? `Edits by ${entry.author ?? 'someone'}`
              : entry.kind === 'pending'
                ? 'Held back by a migration'
                : entry.kind
          } · ${new Date(entry.receivedAt).toLocaleString()}`,
        }),
        ...(entry.kind === 'pending'
          ? [
              h('p', {
                className: 'hint',
                textContent:
                  'Kept on the server as it was stored, in a layout this page does not read.',
              }),
            ]
          : []),
        ...entry.fields.map(field =>
          h(
            'div',
            {},
            h('strong', {
              textContent: labelOf(field.root),
            }),
            ...recoveredText(id, entry, field),
          ),
        ),
      ),
    ),
  );
}

/** A recovered field's text, with a button for the rest if it was cut. */
function recoveredText(
  id: string,
  entry: RecoveryEntry,
  field: RecoveryEntry['fields'][number],
): HTMLElement[] {
  const text = h('pre', {textContent: field.text});
  if (!field.cut) {
    return [text];
  }
  const hint = h('p', {className: 'hint'});
  const more = h('button', {textContent: 'Show all', type: 'button'});
  hint.append('Only the start is shown. ', more);
  more.addEventListener('click', () => {
    fetch(`/api/records/${id}/recovery?entry=${encodeURIComponent(entry.id)}`)
      .then(async response => {
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`);
        }
        const fields: RecoveryEntry['fields'] = await response.json();
        const whole = fields.find(({root}) => root === field.root);
        if (whole === undefined) {
          throw new Error('No such field');
        }
        text.textContent = whole.text;
        hint.remove();
      })
      .catch(error => {
        hint.replaceChildren(
          `The rest could not be loaded (${String(error)}). `,
          more,
        );
      });
  });
  return [text, hint];
}

function labelOf(root: string): string {
  const field = FIELDS.find(f => f.root === root);
  return field === undefined ? root : field.label;
}

/** What a page holds once the room refused one of its edits. */
interface CarriedEdits {
  /** Whose edits they are. */
  readonly author: string;
  /** The page's whole document, a Yjs update, made against `generation`. */
  readonly state: Uint8Array;
  readonly generation: YGeneration | null;
  readonly refused: Refused | null;
  readonly reason: string;
  /**
   * The fields the last notice already shows as the user had them: they did
   * not change since, only what was put back is refused, for the same reason.
   */
  readonly told: ReadonlySet<string>;
  /** The text of each field the user may have changed, as they had it. */
  readonly texts: readonly {readonly root: string; readonly text: string}[];
  /** Where the user was typing (see $getCaretFromEnd). */
  readonly caret: {readonly root: string; readonly fromEnd: number} | null;
  /** Closes the connection they come from, whose fields stay until then. */
  readonly dispose: () => void;
}

/**
 * One connection to the record's room: a new Yjs document, the fields'
 * editors bound to it, presence, and the handshake. `reopen` is called once
 * the room says the document is stale (it was migrated) and this page's
 * own edits, if any, are stored as a recovery record, and once the room
 * refused an edit. The next connection then gets the page's other edits as
 * `carriedEdits`: it shows the fields as they were, read only, until it has synced
 * and put those edits back (putBack).
 */
function connectRecord(
  id: string,
  view: {connection: HTMLElement; fields: HTMLElement; people: HTMLElement},
  reopen: (carried: CarriedEdits | null) => void,
  carriedEdits: CarriedEdits | null,
): () => void {
  const {connection, people} = view;
  const fields = h('div');
  if (carriedEdits === null) {
    view.fields.replaceChildren(fields);
  }
  /** The edits not put back yet. */
  let pending = carriedEdits;
  // One document for the whole record: each field is a root in it.
  const doc = createYDoc();
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const awareness = new Awareness(doc);
  // This page's copy of the record, for the room's acknowledgement of a
  // handoff (see handOff).
  const replica = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  // The generation this page's document is made against: none until the
  // room's first sync (see onSync).
  let generation: YGeneration | null = null;
  // The generation the room sent on this connection.
  let offered: YGeneration | null = null;
  // Set once the room closes the connection for good (see onClosed).
  let closed = false;
  // Set once the page closes this connection.
  let disposed = false;
  /** Whose edits the page holds: who it connects as. */
  let author = currentSession === null ? '' : currentSession.name;
  /** What they may change: the fields shown editable. */
  let role: Role = currentSession === null ? 'viewer' : currentSession.role;
  /** Every role the page had: what it typed can be from an earlier one. */
  const roles = new Set([role]);
  const editors: LexicalEditorWithDispose[] = [];
  const collabs: YCollabBinding[] = [];
  const handshake = (): YHandshake => {
    const each = collabs.map(collab => collab.handshake(generation));
    // One document, so one handshake: the page holds edits of its own if
    // any field does.
    return {...each[0], material: each.some(one => one.material)};
  };
  // The provider connects to `${serverUrl}/${room}`: /api/records/<id>. It
  // reads its parameters again for every connection, so the handshake is a
  // getter: the room sees what the page holds when it connects.
  // The room removes this client's presence when its socket closes: it
  // learns which client is this socket's from the `client` parameter.
  const params = {
    get client() {
      return String(awareness.clientID);
    },
    get handshake() {
      return JSON.stringify(handshake());
    },
  };
  const provider = new WebsocketProvider(
    `${scheme}://${window.location.host}/api/records`,
    id,
    doc,
    {
      awareness,
      connect: false,
      // No BroadcastChannel between this browser's tabs: they would sync
      // with one another whatever generations their documents were made
      // against, past the room's handshake.
      disableBc: true,
      params: params as Record<string, string>,
    },
  );
  // Every client id the page wrote under.
  const clients = new Set([doc.clientID]);
  // Presence goes under the document's client id: @y/websocket announces
  // that one's when it connects.
  const moveClient = (clientID: number) => {
    clients.add(clientID);
    const state = awareness.getLocalState();
    awareness.setLocalState(null);
    awareness.clientID = clientID;
    awareness.setLocalState(state);
  };
  // After the cleanup, where Yjs changes the id.
  doc.on('afterTransactionCleanup', () => {
    if (doc.clientID !== awareness.clientID) {
      // Yjs took a new id, another client having used this one: the room
      // learns the new one with a new connection.
      moveClient(doc.clientID);
      queueMicrotask(() => {
        // Also a socket still opening: it names the old id.
        if (provider.wsconnected || provider.wsconnecting) {
          provider.disconnect();
          provider.connect();
        }
      });
    }
  });
  provider.messageHandlers[MESSAGE_GENERATION] = (_encoder, decoder) => {
    offered = parseYGeneration(decoding.readVarString(decoder));
  };
  // Who the room takes this connection for: whoever signed in since the
  // last one, maybe in another tab.
  provider.messageHandlers[MESSAGE_SESSION] = (_encoder, decoder) => {
    const session = JSON.parse(decoding.readVarString(decoder)) as Session;
    if (currentSession === null || session.id !== currentSession.id) {
      showAccount(session);
      awareness.setLocalStateField('color', colorOf(session.id));
      awareness.setLocalStateField('name', session.name);
    }
    author = session.name;
    if (role !== session.role) {
      role = session.role;
      roles.add(role);
      for (const updateEditable of roleListeners) {
        updateEditable();
      }
    }
  };

  // Which edit the room refused, before it closes the connection for it.
  let refused: Refused | null = null;
  provider.messageHandlers[MESSAGE_REFUSED] = (_encoder, decoder) => {
    const root = decoding.readVarString(decoder);
    refused = {
      root: root === '' ? null : root,
      // In the order they are written (these are evaluated in it).
      // eslint-disable-next-line sort-keys-fix/sort-keys-fix
      inserts: decodeIdSet(decoding.readVarUint8Array(decoder)),
      // eslint-disable-next-line sort-keys-fix/sort-keys-fix
      deletes: decodeIdSet(decoding.readVarUint8Array(decoder)),
    };
  };

  // Presence: the user's name (the room sets it too), a color and each
  // field's selection.
  const cursors: Record<string, YCursor | null> = {};
  awareness.setLocalState({
    color: colorOf(currentSession === null ? '' : currentSession.id),
    cursors,
    name: currentSession === null ? '' : currentSession.name,
  });
  const overlays: (() => void)[] = [];
  const roleListeners: (() => void)[] = [];
  FIELDS.forEach(field => {
    const {editor, element, overlay, updateEditable} = createFieldEditor(
      field,
      doc,
      fields,
      () => closed,
      () => mayEdit(role, field.root),
    );
    roleListeners.push(updateEditable);
    const collab = getExtensionDependencyFromEditor(editor, YCollabExtension)
      .output.collab;
    editors.push(editor);
    collabs.push(collab);
    let sent = 'null';
    const updateCursor = () => {
      const cursor =
        !closed &&
        editor.isEditable() &&
        element.contains(element.ownerDocument.activeElement)
          ? collab.getCursor()
          : null;
      const json = JSON.stringify(cursor);
      if (json !== sent) {
        sent = json;
        cursors[field.root] = cursor;
        awareness.setLocalStateField('cursors', {...cursors});
      }
    };
    const render = () =>
      renderCursors(editor, collab, field.root, overlay, awareness);
    overlays.push(render);
    editor.registerUpdateListener(() => {
      updateCursor();
      render();
    });
    element.addEventListener('focus', updateCursor);
    element.addEventListener('blur', updateCursor);
  });
  const onAwareness = () => {
    for (const render of overlays) {
      render();
    }
    const names = [...awareness.getStates()]
      .filter(([client]) => client !== awareness.clientID)
      .map(([, state]) => (state as PresenceState).name)
      .filter((name): name is string => typeof name === 'string');
    people.textContent =
      names.length === 0 ? '' : `Also here: ${names.join(', ')}`;
  };
  awareness.on('change', onAwareness);
  window.addEventListener('resize', onAwareness);

  const onSync = (synced: boolean) => {
    if (synced) {
      // The document now holds what the room has, of the generation it
      // sent: the editors read it and become editable. A no-op after the
      // first time. (A room whose generation is unknown, a malformed epoch
      // in its storage that no page's update can write, closes such a page
      // as stale when it reconnects: it needs repair, not a page's fix.)
      if (generation === null) {
        generation = offered;
      }
      // What the room has, before this page writes anything.
      const current = pending === null ? null : encodeStateAsUpdate(doc);
      for (const collab of collabs) {
        collab.markSynced();
      }
      if (pending !== null && current !== null) {
        const carried = pending;
        pending = null;
        view.fields.replaceChildren(fields);
        carried.dispose();
        hasUnsentEdits = isUnsent;
        putBack(carried, current);
        // The fields were not on the page when the others' cursors came.
        onAwareness();
      }
    }
  };
  const textOf = (editor: LexicalEditor) =>
    editor.read('latest', () => $getRoot().getTextContent());
  /**
   * The last refusal: each field's text once the rest was put back, and the
   * fields its notice showed.
   */
  let refusal: {
    reason: string;
    shown: Set<string>;
    texts: Map<string, string>;
  } | null = null;
  // Makes the page's edits again, all but the refused one, in this document
  // (see refused.ts). They go to the room like any other edit: one of them
  // that is refused too comes back here without it.
  const putBack = (carried: CarriedEdits, current: Uint8Array) => {
    let merged: ReturnType<typeof mergeWithoutRefused> | null = null;
    // Not under another user's name, nor into a document that a migration
    // rewrote meanwhile: the user copies them from the notice then.
    const {refused: taken} = carried;
    if (
      taken !== null &&
      carried.author === author &&
      carried.generation === generation
    ) {
      try {
        merged = mergeWithoutRefused(current, carried.state, taken, FIELDS);
      } catch (error) {
        console.error('Edits not put back:', error);
      }
    }
    const lost = new Set<string>();
    const texts = new Map<string, string>();
    FIELDS.forEach(({root}, i) => {
      const target = merged === null ? undefined : merged.get(root);
      const isWritable =
        collabs[i].status.kind === 'active' && mayEdit(role, root);
      if (target !== undefined && isWritable) {
        editors[i].update(() => $changeTo(target), {discrete: true});
      }
      texts.set(root, textOf(editors[i]));
      if (
        target === undefined ||
        !isWritable ||
        taken === null ||
        taken.root === null ||
        taken.root === root
      ) {
        lost.add(root);
      }
    });
    const shown = carried.texts.filter(
      ({root, text}) =>
        lost.has(root) && !carried.told.has(root) && text !== texts.get(root),
    );
    refusal = {
      reason: carried.reason,
      shown: new Set([...carried.told, ...shown.map(({root}) => root)]),
      texts,
    };
    const {caret} = carried;
    const caretEditor =
      caret === null
        ? undefined
        : editors[FIELDS.findIndex(({root}) => root === caret.root)];
    if (
      caret !== null &&
      caretEditor !== undefined &&
      caretEditor.isEditable() &&
      // Not if the user went elsewhere meanwhile.
      document.activeElement === document.body
    ) {
      caretEditor.update(() => $selectFromEnd(caret.fromEnd), {discrete: true});
      caretEditor.focus();
    }
    if (carried.told.size > 0 && shown.length === 0 && merged !== null) {
      return;
    }
    showNotice(
      `An edit was not accepted: ${carried.reason}. ${
        merged === null
          ? 'The record is shown as the server has it, without your edits since.'
          : 'It was taken out again; your other edits are kept.'
      }${shown.length === 0 ? '' : ' What you had:'}`,
      shown,
    );
  };
  const onStatus = ({status}: {status: string}) => {
    if (!closed) {
      connection.textContent = status;
      connection.dataset.status = status;
    }
  };
  const showClosed = (message: string) => {
    closed = true;
    for (const editor of editors) {
      editor.setEditable(false);
    }
    connection.textContent = message;
    connection.dataset.status = 'closed';
  };
  const reconnectButton = h('button', {
    textContent: 'Reconnect',
    type: 'button',
  });
  const askToSignIn = (message: string) => {
    connection.replaceChildren(message, reconnectButton);
    connection.dataset.status = 'closed';
  };
  // Connects again after the room closed the connection, as whoever signed
  // in since: the page shows them once the room lets it in
  // (MESSAGE_SESSION).
  const reconnect = () => {
    fetch('/api/session')
      .then(response => (response.ok ? response.json() : null))
      .then((session: Session | null) => {
        if (disposed) {
          // The user left the record meanwhile.
          return;
        }
        if (session === null) {
          askToSignIn('Still signed out: sign in again in another tab, then ');
        } else if (session.name !== author && hasUnsentEdits()) {
          // The room takes edits from the user who made them only.
          askToSignIn(
            `This page holds edits of ${author} that are not saved yet: sign in as ${author} in another tab, then `,
          );
        } else {
          provider.connect();
        }
      })
      .catch(error => {
        console.error('Not reconnected:', error);
        if (!disposed) {
          askToSignIn('Not connected: ');
        }
      });
  };
  reconnectButton.addEventListener('click', reconnect);
  // The room ended the session (a close code @y/websocket does not
  // reconnect after): what is typed from now on would not be stored, so the
  // editors stay read only, whatever the binding does.
  const onClosed = ({code, reason}: {code: number; reason: string}) => {
    if (code === CLOSE_CODES.signedOut) {
      // Edits typed meanwhile stay in the document, and are sent once the
      // page reconnects.
      askToSignIn('Signed out: sign in again in another tab, then ');
    } else if (code === CLOSE_CODES.clientInUse) {
      // Another session holds this page's presence client id, or another
      // user wrote under it (this page's before, signed in anew): the page
      // takes a new one and connects again, the same document (and its
      // unsent edits) included. The document writes under it too, as Yjs
      // does when another client uses its id.
      // From the range Yjs draws its own from (53 bits).
      const [high, low] = crypto.getRandomValues(new Uint32Array(2));
      doc.clientID = (high & 0x1fffff) * 2 ** 32 + low;
      moveClient(doc.clientID);
      reconnect();
    } else if (code === CLOSE_CODES.stale && pending !== null) {
      // Migrated before this page synced: its document is empty.
      const carried = pending;
      pending = null;
      dispose();
      reopen(carried);
    } else if (code === CLOSE_CODES.stale) {
      showClosed('The record changed on the server: reopening it…');
      // What the room never confirmed goes into the handoff, which goes on
      // after the user leaves (pendingHandoffs keeps the tab from closing).
      hasUnsentEdits = () => false;
      handOff().then(
        () => {
          if (!disposed) {
            reopen(null);
          }
        },
        error => {
          console.error('Edits not handed off:', error);
          // Once disposed, handOff showed them apart. Until then they are
          // only in the fields: leaving asks first.
          if (!disposed) {
            hasUnsentEdits = () => true;
          }
          showClosed(
            `Your edits could not be saved (${String(error)}): copy them from the fields below, then reload the page.`,
          );
        },
      );
    } else if (code === CLOSE_CODES.refusedEdit) {
      // The page's document holds the refused edit, and later ones on top
      // of it, and Yjs cannot take one back out: the page opens the record
      // again in a new document, and puts its other edits back there.
      const active = editors.findIndex(editor => {
        const element = editor.getRootElement();
        return element !== null && element.contains(document.activeElement);
      });
      const fromEnd =
        active === -1
          ? null
          : editors[active].read('latest', () => $getCaretFromEnd());
      // Freezing one field can still write to the shared document.
      const texts = collabs.map((collab, i) => ({
        root: FIELDS[i].root,
        text: collab.freeze().text,
      }));
      closed = true;
      for (const editor of editors) {
        editor.setEditable(false);
      }
      // The next connection shows who else is here.
      awareness.off('change', onAwareness);
      const last = refusal;
      reopen({
        author,
        caret: fromEnd === null ? null : {fromEnd, root: FIELDS[active].root},
        dispose,
        generation,
        reason,
        refused,
        state: encodeStateAsUpdate(doc),
        texts: texts.filter(
          one =>
            one.text.trim() !== '' &&
            [...roles].some(each => mayEdit(each, one.root)),
        ),
        told: new Set(
          last !== null && last.reason === reason
            ? texts
                .filter(
                  one =>
                    last.shown.has(one.root) &&
                    last.texts.get(one.root) === one.text,
                )
                .map(one => one.root)
            : [],
        ),
      });
    } else if (code === CLOSE_CODES.refuseLayout) {
      showClosed('This page is out of date for this record: reload the page.');
    } else {
      showClosed(
        `closed (${reason || code}): changes made from now on are not saved${
          hasUnsentEdits()
            ? ', and some made before may not be either: copy them from the fields'
            : ''
        }. Reload the page.`,
      );
    }
  };
  // The page's own edits, stored as a recovery record before the page
  // drops its document (y-server.md, "Migrating stored documents"): only
  // once the room acknowledges a record of them, for this room, this page's
  // replica and the generation its document was made against.
  const handOff = async () => {
    // Every field frozen first: freezing one can still write to the shared
    // document (an IME composition ended, a batched update committed).
    const edits = collabs.map(collab => collab.freeze());
    const material = handshake().material;
    if (!material && !edits.some(edit => edit.differs)) {
      return;
    }
    const upload: RecoveryUpload = {
      clients: [...clients],
      fields: FIELDS.map((field, i) => ({
        differs: edits[i].differs,
        json: edits[i].json,
        root: field.root,
        text: edits[i].text,
      })),
      generation,
      layouts: handshake().layouts,
      replica,
      schemaVersion: SCHEMA_VERSION,
      // One document: the last field's state holds every field's writes.
      snapshot: toBase64(edits[edits.length - 1].state),
    };
    // The same bytes until the room acknowledges them, also after the user
    // leaves the record (the edits are in `body`): a failure may be passing
    // (the network, the room restarting, a session to sign in again). A
    // refusal would only be refused again.
    const body = JSON.stringify(upload);
    pendingHandoffs++;
    let noticed = false;
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await uploadOnce(body);
          return;
        } catch (error) {
          if (error instanceof RefusedUpload) {
            throw error;
          }
          console.warn('Edits not handed off yet:', error);
          if (disposed && !noticed && attempt >= NOTICE_AFTER_ATTEMPTS) {
            noticed = true;
            // The record's view is gone: the user hears of it apart.
            showNotice(
              `Your edits to a record are not saved yet (${String(error)}). The page keeps trying while it is open; copy them from here in case:`,
              upload.fields,
            );
          }
          if (!disposed) {
            connection.textContent = `Saving your edits failed (${String(error)}${
              error instanceof SignedOutUpload
                ? `: sign in as ${author} in another tab`
                : ''
            }); trying again…`;
          }
          await new Promise(resolve =>
            setTimeout(resolve, Math.min(30_000, 1000 * 2 ** attempt)),
          );
        }
      }
    } catch (error) {
      if (disposed) {
        // The record's view is gone: the edits are shown apart.
        showNotice(
          `Your edits to a record could not be saved (${String(error)}). Copy them from here:`,
          upload.fields,
        );
      }
      throw error;
    } finally {
      pendingHandoffs--;
    }
  };
  const uploadOnce = async (body: string) => {
    const response = await fetch(
      `/api/records/${id}/recovery?author=${encodeURIComponent(author)}`,
      {
        body,
        headers: {'Content-Type': 'application/json'},
        method: 'POST',
      },
    );
    if (!response.ok) {
      const message = `${response.status} ${response.statusText}`;
      throw response.status === 401
        ? new SignedOutUpload(message)
        : REFUSALS.has(response.status)
          ? new RefusedUpload(message)
          : new Error(message);
    }
    const ack = (await response.json()) as Record<string, unknown>;
    if (
      ack.v !== 1 ||
      ack.room !== id ||
      ack.replica !== replica ||
      ack.sourceGeneration !== (generation ?? UNKNOWN_GENERATION) ||
      typeof ack.record !== 'string' ||
      typeof ack.hash !== 'string'
    ) {
      throw new Error('the server did not acknowledge them');
    }
  };
  provider.on('sync', onSync);
  provider.on('status', onStatus);
  provider.on('closed', onClosed);
  provider.connect();
  // @y/websocket's own count of the updates the room has not sent back.
  // Also once the room closed the connection for good: what it never
  // confirmed is then only in the fields.
  const isUnsent = () => provider.syncStatus.localUpdatesSynced === false;
  hasUnsentEdits = () => pending !== null || isUnsent();

  function dispose() {
    disposed = true;
    if (pending !== null) {
      pending.dispose();
    }
    hasUnsentEdits = () => false;
    provider.off('sync', onSync);
    provider.off('status', onStatus);
    provider.off('closed', onClosed);
    awareness.off('change', onAwareness);
    window.removeEventListener('resize', onAwareness);
    for (const editor of editors) {
      editor.dispose();
    }
    provider.destroy();
    awareness.destroy();
    doc.destroy();
  }
  return dispose;
}

/** Draws the other users' selections in `root`'s field. */
function renderCursors(
  editor: LexicalEditor,
  collab: YCollabBinding,
  root: string,
  overlay: HTMLElement,
  awareness: Awareness,
): void {
  overlay.replaceChildren();
  const origin = overlay.getBoundingClientRect();
  for (const [client, value] of awareness.getStates()) {
    const state = value as PresenceState;
    if (
      client === awareness.clientID ||
      typeof state.cursors !== 'object' ||
      state.cursors === null
    ) {
      continue;
    }
    const cursor = (state.cursors as Record<string, unknown>)[root];
    if (
      typeof cursor !== 'object' ||
      cursor === null ||
      !('anchor' in cursor) ||
      !('focus' in cursor)
    ) {
      continue;
    }
    // Only a color colorOf makes: the value goes into the page's CSS.
    const color =
      typeof state.color === 'string' &&
      /^hsl\(\d{1,3} 70% 45%\)$/.test(state.color)
        ? state.color
        : 'gray';
    const name = typeof state.name === 'string' ? state.name : '';
    // 'latest': this runs in update listeners, where committing another
    // update would be out of place.
    editor.read('latest', () => {
      let points;
      try {
        points = collab.binding.$resolveCursor(cursor as YCursor);
      } catch (error) {
        // Another release's cursor, or not one at all.
        console.warn(`[${root}] cursor of ${client} not shown:`, error);
        return;
      }
      if (points === null) {
        return;
      }
      const {anchor, focus} = points;
      const selection = createDOMRange(
        editor,
        anchor.getNode(),
        anchor.offset,
        focus.getNode(),
        focus.offset,
      );
      const caret = createDOMRange(
        editor,
        focus.getNode(),
        focus.offset,
        focus.getNode(),
        focus.offset,
      );
      if (selection !== null && !selection.collapsed) {
        for (const rect of createRectsFromDOMRange(editor, selection)) {
          const highlight = h('div', {className: 'remote-selection'});
          overlay.append(highlight);
          place(highlight, rect, origin, color);
        }
      }
      const rect = caret === null ? null : caretRect(caret);
      if (rect !== null) {
        const mark = h(
          'div',
          {className: 'remote-caret'},
          h('span', {textContent: name}),
        );
        overlay.append(mark);
        place(mark, rect, origin, color);
      }
    });
  }
}

/** Where to draw a caret at `caret`, a collapsed range. */
function caretRect(caret: Range): DOMRect | null {
  const rects = caret.getClientRects();
  if (rects.length > 0) {
    return rects[0];
  }
  // Between two nodes, such as on a blank line after a line break, a range
  // has no box: the start of the node after it, or the end of the one before.
  const {childNodes} = caret.startContainer;
  const next = childNodes[caret.startOffset];
  const previous = childNodes[caret.startOffset - 1];
  const node = next || previous;
  if (!node) {
    return null;
  }
  const range = caret.cloneRange();
  range.selectNode(node);
  const boxes = range.getClientRects();
  if (boxes.length === 0) {
    return null;
  }
  const box = next ? boxes[0] : boxes[boxes.length - 1];
  return new DOMRect(next ? box.left : box.right, box.top, 0, box.height);
}

function place(
  element: HTMLElement,
  rect: DOMRect,
  origin: DOMRect,
  color: string,
): void {
  element.style.left = `${rect.left - origin.left}px`;
  element.style.top = `${rect.top - origin.top}px`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
  element.style.setProperty('--color', color);
}

/** A color for a session, the same on every page. */
function colorOf(sessionId: string): string {
  let hash = 0;
  for (const char of sessionId) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return `hsl(${hash % 360} 70% 45%)`;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function createFieldEditor(
  field: FieldDefinition,
  doc: ReturnType<typeof createYDoc>,
  container: HTMLElement,
  isClosed: () => boolean,
  isAllowed: () => boolean,
): {
  editor: LexicalEditorWithDispose;
  element: HTMLElement;
  overlay: HTMLElement;
  /** To call when isAllowed's answer changed. */
  updateEditable: () => void;
} {
  const status = h('span', {className: 'field-status'});
  const element = h('div', {
    className: field.singleLine ? 'editor single-line' : 'editor',
  });
  // The other users' cursors, drawn over the editor.
  const overlay = h('div', {className: 'cursors'});
  container.append(
    h(
      'section',
      {className: 'field'},
      h('label', {textContent: field.label}, status),
      h('div', {className: 'editor-frame'}, element, overlay),
    ),
  );
  let binding: YStatus | null = null;
  const showStatus = () => {
    status.textContent =
      binding !== null && binding.kind === 'readonly'
        ? `read only (${binding.cause.code})`
        : isAllowed()
          ? ''
          : 'read only for you';
  };
  const editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        ...field.extensions,
        yCollab({
          doc,
          onStatus: value => {
            binding = value;
            showStatus();
          },
          root: field.root,
          schemaVersion: SCHEMA_VERSION,
          // The editor stays read only until markSynced(), after the
          // provider's first sync.
          synced: false,
        }),
      ],
      name: `@lexical/dev-cloudflare-collab-y/${field.root}`,
      onWarn: warning => console.warn(`[${field.root}]`, warning),
      register: fieldEditor =>
        mergeRegister(
          field.singleLine ? registerSingleLine(fieldEditor) : () => {},
          field.maxLength !== null
            ? registerMaxLength(fieldEditor, field.maxLength)
            : () => {},
        ),
    }),
  );
  // The binding keeps the editor non-editable until it has read the
  // document, and while it is read only.
  const showEditable = (editable: boolean) => {
    if (editable && !isAllowed()) {
      // Calls this again. The room checks each edit, whatever the page does.
      editor.setEditable(false);
      return;
    }
    element.contentEditable = String(editable && !isClosed());
  };
  showEditable(editor.isEditable());
  editor.registerEditableListener(showEditable);
  editor.setRootElement(element);
  const updateEditable = () => {
    showStatus();
    if (binding !== null && binding.kind === 'active' && !isClosed()) {
      editor.setEditable(isAllowed());
    }
  };
  return {editor, element, overlay, updateEditable};
}

/** Keeps a plain-text editor to one line: Enter does nothing (also where
 * it arrives as an input event only, as from some virtual keyboards), and a
 * line break that arrives another way (a paste) becomes a space. Only this
 * page's own edits run it: @lexical/y reads remote changes without running
 * transforms. */
function registerSingleLine(editor: LexicalEditor): () => void {
  return mergeRegister(
    editor.registerCommand(
      KEY_ENTER_COMMAND,
      event => {
        if (event !== null) {
          event.preventDefault();
        }
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ),
    editor.registerCommand(
      INSERT_PARAGRAPH_COMMAND,
      () => true,
      COMMAND_PRIORITY_HIGH,
    ),
    editor.registerCommand(
      INSERT_LINE_BREAK_COMMAND,
      () => true,
      COMMAND_PRIORITY_HIGH,
    ),
    editor.registerNodeTransform(LineBreakNode, node => {
      node.replace($createTextNode(' '));
    }),
  );
}

/**
 * Keeps what the user types or pastes within `maxLength`, so that the room
 * does not have to refuse it (see policy.ts).
 */
function registerMaxLength(
  editor: LexicalEditor,
  maxLength: number,
): () => void {
  return editor.registerNodeTransform(RootNode, root => {
    const size = root.getTextContentSize();
    const before = editor.read(editor.getEditorState(), () =>
      $getRoot().getTextContentSize(),
    );
    const selection = $getSelection();
    // Another user's edit can take the field past its limit: only what makes
    // it longer is cut.
    const excess = size - Math.max(maxLength, before);
    if (excess > 0 && $isRangeSelection(selection) && selection.isCollapsed()) {
      $deleteBefore(selection.anchor, excess);
    }
  });
}

/** Deletes the `count` UTF-16 code units of text before `point`. */
function $deleteBefore(point: PointType, count: number): void {
  let node: LexicalNode | null = point.getNode();
  let end = point.offset;
  if ($isElementNode(node)) {
    node = node.getChildAtIndex(end - 1);
    end = Infinity;
  }
  let rest = count;
  while (rest > 0 && $isTextNode(node)) {
    const previous: LexicalNode | null = node.getPreviousSibling();
    const text = node.getTextContent();
    end = Math.min(end, text.length);
    let start = Math.max(0, end - rest);
    rest -= end - start;
    if (
      /^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(start - 1, start + 1))
    ) {
      // Not half of a surrogate pair.
      start--;
    }
    if ($isTabNode(node)) {
      // Always whole: spliceText throws on it.
      node.remove();
    } else {
      node.spliceText(start, end - start, '', true);
    }
    node = previous;
    end = Infinity;
  }
}

window.addEventListener('hashchange', route);
fetch('/api/session')
  .then(async response => {
    signedIn(response.ok ? await response.json() : null);
  })
  .catch(error => {
    app.append(
      h('p', {
        className: 'error',
        textContent: `Could not reach the server: ${String(error)}`,
      }),
    );
  });
