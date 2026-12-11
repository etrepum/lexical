/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The page: a list of records (#/) and a record's editors (#/records/<id>).
// A record's fields are Lexical editors bound with @lexical/y to the roots
// of one Yjs document, which one @y/websocket provider syncs with the
// record's Durable Object.

import {
  buildEditorFromExtensions,
  getExtensionDependencyFromEditor,
} from '@lexical/extension';
import {createYDoc, yCollab, YCollabExtension, type YStatus} from '@lexical/y';
import {Awareness} from '@y/protocols/awareness';
import {WebsocketProvider} from '@y/websocket';
import {
  $createTextNode,
  COMMAND_PRIORITY_HIGH,
  defineExtension,
  KEY_ENTER_COMMAND,
  type LexicalEditor,
  type LexicalEditorWithDispose,
  LineBreakNode,
  mergeRegister,
} from 'lexical';

import {
  type FieldDefinition,
  FIELDS,
  isRecordId,
  type RecordSummary,
  SCHEMA_VERSION,
} from '../shared/fields';

const app = document.getElementById('app')!;
let teardown: (() => void) | null = null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

function route(): void {
  if (teardown !== null) {
    teardown();
    teardown = null;
  }
  app.replaceChildren();
  const match = /^#\/records\/([^/]+)$/.exec(window.location.hash);
  teardown =
    match !== null && isRecordId(match[1]) ? showRecord(match[1]) : showList();
}

// The list ------------------------------------------------------------------

function showList(): () => void {
  const search = h('input', {
    placeholder: 'Search names and summaries',
    type: 'search',
  });
  const create = h('button', {textContent: 'New record', type: 'button'});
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
    const response = await fetch(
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
      fetch('/api/records', {method: 'POST', signal: controller.signal})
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
  fetch(`/api/records/${id}`, {signal: controller.signal})
    .then(response => {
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

function openRecord(id: string): () => void {
  const connection = h('span', {className: 'connection'});
  app.append(
    h(
      'div',
      {className: 'toolbar'},
      h('a', {href: '#/', textContent: '← Records'}),
      connection,
    ),
  );

  // One document for the whole record: each field is a root in it.
  const doc = createYDoc();
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  // The provider connects to `${serverUrl}/${room}`: /api/records/<id>.
  // The room removes this client's presence when its socket closes: it
  // learns which client is this socket's from the `client` parameter.
  const awareness = new Awareness(doc);
  const provider = new WebsocketProvider(
    `${scheme}://${window.location.host}/api/records`,
    id,
    doc,
    {awareness, connect: false, params: {client: String(awareness.clientID)}},
  );
  // Set once the room closes the connection for good (see onClosed).
  let closed = false;
  const editors = FIELDS.map(field =>
    createFieldEditor(field, doc, () => closed),
  );
  const collabs = editors.map(
    editor =>
      getExtensionDependencyFromEditor(editor, YCollabExtension).output.collab,
  );

  const onSync = (synced: boolean) => {
    if (synced) {
      // The document now holds what the room has: the editors read it and
      // become editable. A no-op after the first time.
      for (const collab of collabs) {
        collab.markSynced();
      }
    }
  };
  const onStatus = ({status}: {status: string}) => {
    connection.textContent = status;
    connection.dataset.status = status;
  };
  // The room refused something this page sent (a close code @y/websocket
  // does not reconnect after): what is typed from now on would not be
  // stored, so the editors stay read only, whatever the binding does.
  const onClosed = ({code, reason}: {code: number; reason: string}) => {
    closed = true;
    provider.disconnectBc();
    for (const editor of editors) {
      editor.setEditable(false);
    }
    connection.textContent = `closed (${reason || code}): changes made from now on are not saved. Reload the page.`;
    connection.dataset.status = 'closed';
  };
  provider.on('sync', onSync);
  provider.on('status', onStatus);
  provider.on('closed', onClosed);
  provider.connect();

  return () => {
    provider.off('sync', onSync);
    provider.off('status', onStatus);
    provider.off('closed', onClosed);
    for (const editor of editors) {
      editor.dispose();
    }
    provider.destroy();
    awareness.destroy();
    doc.destroy();
  };
}

function createFieldEditor(
  field: FieldDefinition,
  doc: ReturnType<typeof createYDoc>,
  isClosed: () => boolean,
): LexicalEditorWithDispose {
  const status = h('span', {className: 'field-status'});
  const element = h('div', {
    className: field.singleLine ? 'editor single-line' : 'editor',
  });
  app.append(
    h(
      'section',
      {className: 'field'},
      h('label', {textContent: field.label}, status),
      element,
    ),
  );
  const showStatus = (value: YStatus) => {
    status.textContent =
      value.kind === 'readonly' ? `read only (${value.cause.code})` : '';
  };
  const editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        ...field.extensions,
        yCollab({
          doc,
          onStatus: showStatus,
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
        field.singleLine ? registerSingleLine(fieldEditor) : () => {},
    }),
  );
  // The binding keeps the editor non-editable until it has read the
  // document, and while it is read only.
  const showEditable = (editable: boolean) => {
    element.contentEditable = String(editable && !isClosed());
  };
  showEditable(editor.isEditable());
  editor.registerEditableListener(showEditable);
  editor.setRootElement(element);
  return editor;
}

/** Keeps a plain-text editor to one line: Enter does nothing, and a line
 * break that arrives another way (a paste) becomes a space. Only this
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
    editor.registerNodeTransform(LineBreakNode, node => {
      node.replace($createTextNode(' '));
    }),
  );
}

window.addEventListener('hashchange', route);
route();
