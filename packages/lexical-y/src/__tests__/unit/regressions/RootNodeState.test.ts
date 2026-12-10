/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// @vitest-environment node

// NodeState set on the root (document metadata: the playground's page setup,
// headers and footers) reached no other client and no fresh reader: the
// document stores the root's children, not its fields (D113). With
// `rootState`, the binding stores the root's NodeState as attributes of the
// shared root: every client, a fresh reader and the undo history get it.

import {
  buildEditorFromExtensions,
  configExtension,
  defineExtension,
  getExtensionDependencyFromEditor,
} from '@lexical/extension';
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getEditor,
  $getRoot,
  $getState,
  $hasUpdateTag,
  $setSelection,
  $setState,
  COLLABORATION_TAG,
  createState,
  type LexicalEditor,
  TextNode,
} from 'lexical';
import {describe, expect, onTestFinished, test} from 'vitest';

import {createYDoc, yCollab, YCollabExtension} from '../../..';
import {Writer} from '../../../internal/Write';
import {
  expectConverged,
  freshReader,
  NODES,
  type Peer,
  setup,
} from '../../utils/harness';

const title = createState('root_title', {
  parse: v => (typeof v === 'string' ? v : ''),
});
const setup2 = createState('root_setup', {
  parse: v =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as {size?: string})
      : null,
});

/** Throws on one value, as a StateConfig that validates may. */
const picky = createState('root_picky', {
  parse: v => {
    if (v === 'boom') {
      throw new Error('unparseable');
    }
    return typeof v === 'string' ? v : '';
  },
});
/** Parses a hole (stored as null) as 0. */
const widths = createState('root_widths', {
  parse: v =>
    Array.isArray(v) ? v.map(x => (typeof x === 'number' ? x : 0)) : [],
});

/** Runs an app's code in the update of the next remote read. */
const inRead = new WeakMap<LexicalEditor, () => void>();
class ReadHook extends TextNode {
  $config() {
    return this.config('root_state_read_hook', {extends: TextNode});
  }
  selectionTransform(): void {
    const editor = $getEditor();
    const run = inRead.get(editor);
    if (run !== undefined && $hasUpdateTag(COLLABORATION_TAG)) {
      inRead.delete(editor);
      run();
    }
  }
}

const $title = () => $getState($getRoot(), title);
const $setup = () => $getState($getRoot(), setup2);
const readAll = (peers: Peer[], fn: () => unknown) =>
  peers.map(p => p.read(fn));

const $init = () =>
  $getRoot().append($createParagraphNode().append($createTextNode('one')));

describe('root NodeState with rootState', () => {
  for (const gc of [false, true]) {
    test(`reaches every client and a fresh reader, gc ${gc}`, async () => {
      const t = await setup($init, {gc, rootState: true});
      t.a.update(() => {
        $setState($getRoot(), title, 'T');
        $setState($getRoot(), setup2, {size: 'A4'});
      });
      await t.sync();
      const fresh = await freshReader(t.a);
      expect(readAll([t.a, t.b, fresh], $title)).toEqual(['T', 'T', 'T']);
      expect(readAll([t.a, t.b, fresh], $setup)).toEqual([
        {size: 'A4'},
        {size: 'A4'},
        {size: 'A4'},
      ]);
      await expectConverged([...t.peers, fresh]);

      // Changed and reset to its default on another client.
      t.b.update(() => {
        $setState($getRoot(), title, 'U');
        $setState($getRoot(), setup2, null);
      });
      await t.sync();
      const fresh2 = await freshReader(t.b);
      expect(readAll([t.a, t.b, fresh2], $title)).toEqual(['U', 'U', 'U']);
      expect(readAll([t.a, t.b, fresh2], $setup)).toEqual([null, null, null]);
      await expectConverged([...t.peers, fresh2]);
    });
  }

  test('is in the initial content a client seeds', async () => {
    const t = await setup(
      () => {
        $init();
        $setState($getRoot(), title, 'seeded');
      },
      {rootState: true},
    );
    await t.sync();
    const fresh = await freshReader(t.a);
    expect(readAll([t.a, t.b, fresh], $title)).toEqual([
      'seeded',
      'seeded',
      'seeded',
    ]);
    await expectConverged([...t.peers, fresh]);
  });

  test('concurrent changes converge', async () => {
    const t = await setup($init, {rootState: true});
    t.offline();
    t.a.update(() => $setState($getRoot(), title, 'from a'));
    t.b.update(() => $setState($getRoot(), title, 'from b'));
    await t.sync();
    const [a, b] = readAll(t.peers, $title);
    expect(a).toBe(b);
    expect(['from a', 'from b']).toContain(a);
    await expectConverged(t.peers);
  });

  test('is undone and redone with the rest of the edit', async () => {
    const t = await setup($init, {rootState: true});
    t.a.update(() => {
      $setState($getRoot(), title, 'T');
      $getRoot().getFirstChildOrThrow().selectEnd().insertText('!');
    });
    await t.sync();
    t.a.undo();
    await t.sync();
    expect(readAll(t.peers, $title)).toEqual(['', '']);
    expect(t.a.describe()).toBe('paragraph("one")');
    t.a.binding.redo();
    await t.sync();
    expect(readAll(t.peers, $title)).toEqual(['T', 'T']);
    await expectConverged(t.peers);
  });

  test('set while read only, is read back', async () => {
    const t = await setup($init, {rootState: true});
    t.a.update(() => $setState($getRoot(), title, 'T'));
    await t.sync();
    (t.a.binding as unknown as {setStatus(s: string): void}).setStatus(
      'readonly',
    );
    t.a.update(() => $setState($getRoot(), title, 'not stored'));
    await t.sync();
    const fresh = await freshReader(t.a);
    expect(readAll([t.a, t.b, fresh], $title)).toEqual(['T', 'T', 'T']);
  });

  test('is written by the recovery of a write that fails', async () => {
    const t = await setup($init, {rootState: true});
    const run = Writer.prototype.$run;
    let fault = true;
    Writer.prototype.$run = function (this: Writer) {
      if (fault && this.tr.doc === t.a.doc) {
        fault = false;
        throw new Error('a fault before the write');
      }
      return run.call(this);
    };
    onTestFinished(() => {
      Writer.prototype.$run = run;
    });
    t.a.update(() => $setState($getRoot(), title, 'T'));
    Writer.prototype.$run = run;
    await t.sync();
    expect(fault).toBe(false);
    expect(
      t.a.warnings.filter(w => w.includes('could not be written')),
    ).toHaveLength(1);
    const fresh = await freshReader(t.a);
    expect(readAll([t.a, t.b, fresh], $title)).toEqual(['T', 'T', 'T']);
  });

  test("set by an app's code in a remote read, is written", async () => {
    const t = await setup(
      () =>
        $getRoot().append(
          $createParagraphNode().append(
            $create(ReadHook).setTextContent('anchor'),
          ),
          $createParagraphNode().append($createTextNode('other')),
        ),
      {nodes: [...NODES, ReadHook], rootState: true},
    );
    t.a.update(() => $getRoot().getAllTextNodes()[0].select(1, 1));
    await t.sync();
    inRead.set(t.a.editor, () => $setState($getRoot(), title, 'app'));
    t.b.update(() => {
      $getRoot().getAllTextNodes().at(-1)!.spliceText(5, 0, '!');
      $setSelection(null);
    });
    await t.sync();
    expect(inRead.has(t.a.editor)).toBe(false);
    const fresh = await freshReader(t.a);
    expect(readAll([t.a, t.b, fresh], $title)).toEqual(['app', 'app', 'app']);
  });

  test('a value the editor cannot parse is reported, and content still reads', async () => {
    const t = await setup($init, {rootState: true});
    t.b.update(() => {
      $setState($getRoot(), picky, 'fine');
      $setState($getRoot(), title, 'T');
    });
    await t.sync();
    t.a.update(() => {
      $setState($getRoot(), picky, 'boom');
      $getRoot().append($createParagraphNode().append($createTextNode('two')));
    });
    await t.sync();
    expect(t.b.errors).toEqual([]);
    expect(t.b.describe()).toBe('paragraph("one") / paragraph("two")');
    // Read only, as for a stored node's value its class throws on, and the
    // root keeps the NodeState it had.
    expect(t.b.binding.status).toBe('readonly');
    expect(t.b.read(() => [$getState($getRoot(), picky), $title()])).toEqual([
      'fine',
      'T',
    ]);
    expect(
      t.b.warnings.filter(w => w.includes('cannot read: root')),
    ).toHaveLength(1);
  });

  for (const route of ['an edit', 'the seed'] as const) {
    test(`a value holding an array hole shows as readers parse it, in ${route}`, async () => {
      const holed: number[] = [100];
      holed[2] = 50;
      const t = await setup(
        () => {
          $init();
          if (route === 'the seed') {
            $setState($getRoot(), widths, holed);
          }
        },
        {rootState: true},
      );
      if (route === 'an edit') {
        t.a.update(() => $setState($getRoot(), widths, holed));
      }
      await t.sync();
      const fresh = await freshReader(t.a);
      expect(
        readAll([t.a, t.b, fresh], () => $getState($getRoot(), widths)),
      ).toEqual([
        [100, 0, 50],
        [100, 0, 50],
        [100, 0, 50],
      ]);
    });
  }

  test('set by an earlier config of the extension, is kept by yCollab', () => {
    const doc = createYDoc();
    const editor = buildEditorFromExtensions(
      defineExtension({
        dependencies: [
          configExtension(YCollabExtension, {rootState: true}),
          yCollab({doc, onStatus: () => {}, schemaVersion: 1, synced: true}),
        ],
        name: 'root-state-config-order',
      }),
    );
    onTestFinished(() => editor.dispose());
    expect(
      getExtensionDependencyFromEditor(editor, YCollabExtension).config
        .rootState,
    ).toBe(true);
    editor.update(() => $setState($getRoot(), title, 'T'), {discrete: true});
    expect(
      getExtensionDependencyFromEditor(
        editor,
        YCollabExtension,
      ).output.binding.root.getAttr('s:root_title'),
    ).toBe('T');
  });
});
