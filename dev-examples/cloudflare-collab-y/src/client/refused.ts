/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// What a page does once the room refused one of its edits. Yjs cannot take
// an edit back out of a document that holds it, and undoing it would send
// the edit and its undo to everyone. So the page loads the record again in a
// new document, finds what its old one holds beyond that without the refused
// edit, and makes those changes again in the new one. The old document, and
// the undo, never leave the page.

import {createYDoc} from '@lexical/y';
import {readYState} from '@lexical/y/headless';
import {
  applyUpdate,
  encodeStateAsUpdate,
  type IdSet,
  undoContentIds,
} from '@y/y';
import {
  $getEditor,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  $parseSerializedNode,
  type ElementNode,
  type LexicalNode,
  type SerializedEditorState,
  type SerializedElementNode,
  type SerializedLexicalNode,
  type SerializedTextNode,
} from 'lexical';
import {diff} from 'lib0/diff/patience';

import {type FieldDefinition, headlessConfig} from '../shared/fields';

/** Which edit the room refused (MESSAGE_REFUSED). */
export interface Refused {
  /** The field that broke a rule, or null: the update as a whole did. */
  readonly root: string | null;
  readonly inserts: IdSet;
  readonly deletes: IdSet;
}

/**
 * What each field holds once the page's own edits, but not the refused one,
 * are merged with the record as the room has it.
 *
 * @param current - The record as the room has it (a Yjs update).
 * @param mine - The page's document, the refused edit included.
 */
export function mergeWithoutRefused(
  current: Uint8Array,
  mine: Uint8Array,
  refused: Refused,
  fields: readonly FieldDefinition[],
): Map<string, SerializedEditorState> {
  // Without garbage collection, and the room's state first: what the refused
  // edit deleted is then still there to restore, as the room has it.
  const doc = createYDoc(current, {gc: false});
  try {
    applyUpdate(doc, mine);
    const read = (undone: boolean) =>
      fields
        .filter(
          ({root}) =>
            (refused.root === null || refused.root === root) === undone,
        )
        .map(field => [field.root, readField(doc, field)] as const);
    // An update holds several fields' edits after the page was offline: only
    // the refused field's part is undone.
    const kept = read(false);
    undoContentIds(doc, {deletes: refused.deletes, inserts: refused.inserts});
    return new Map([...kept, ...read(true)]);
  } finally {
    doc.destroy();
  }
}

function readField(
  doc: ReturnType<typeof createYDoc>,
  field: FieldDefinition,
): SerializedEditorState {
  return readYState(encodeStateAsUpdate(doc), headlessConfig(field), () =>
    $getEditor().getEditorState().toJSON(),
  );
}

/**
 * Changes the editor's content to `target`, touching only what differs: the
 * binding writes each change to the document as the user's edit, and others
 * may be editing the rest.
 */
export function $changeTo(target: SerializedEditorState): void {
  $changeChildren(
    $getRoot(),
    $getEditor().getEditorState().toJSON().root,
    target.root,
  );
}

/** `from` is what `element` holds, serialized. */
function $changeChildren(
  element: ElementNode,
  from: SerializedElementNode,
  to: SerializedElementNode,
): void {
  const hunks = diff(
    from.children.map(child => JSON.stringify(child)),
    to.children.map(child => JSON.stringify(child)),
  );
  const children = element.getChildren();
  /** How many more children `to` has than `from`, before the hunk. */
  let shift = 0;
  for (const {index, insert, remove} of hunks) {
    const added = to.children.slice(
      index + shift,
      index + shift + insert.length,
    );
    // The first ones are taken for the same children, changed.
    const changed = Math.min(insert.length, remove.length);
    for (let i = 0; i < changed; i++) {
      $changeNode(children[index + i], from.children[index + i], added[i]);
    }
    element.splice(
      index + shift + changed,
      remove.length - changed,
      added.slice(changed).map($parseSerializedNode),
    );
    shift += insert.length - remove.length;
  }
}

function $changeNode(
  node: LexicalNode,
  from: SerializedLexicalNode,
  to: SerializedLexicalNode,
): void {
  if (JSON.stringify(from) === JSON.stringify(to)) {
    return;
  }
  if ($isTextNode(node) && sameBut('text', from, to)) {
    node.setTextContent((to as SerializedTextNode).text);
  } else if ($isElementNode(node) && sameBut('children', from, to)) {
    $changeChildren(
      node,
      from as SerializedElementNode,
      to as SerializedElementNode,
    );
  } else {
    node.replace($parseSerializedNode(to));
  }
}

function sameBut(
  key: string,
  a: SerializedLexicalNode,
  b: SerializedLexicalNode,
): boolean {
  return (
    JSON.stringify({...a, [key]: null}) === JSON.stringify({...b, [key]: null})
  );
}

/**
 * Where the caret is, counted from the end of the field: what the user just
 * typed, refused or not, is before it. Null without one.
 */
export function $getCaretFromEnd(): number | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) {
    return null;
  }
  const {focus} = selection;
  const node = focus.getNode();
  let leaf: LexicalNode = node;
  let after = 0;
  if ($isTextNode(node)) {
    after = node.getTextContentSize() - focus.offset;
  } else if ($isElementNode(node) && !node.isEmpty()) {
    const child = node.getChildAtIndex(focus.offset);
    // Before the child there, or after the last one.
    leaf = $leavesOf(child ?? node).at(child === null ? -1 : 0)!;
    after = child === null ? 0 : $sizeOf(leaf);
  }
  const leaves = $leavesOf($getRoot());
  const index = leaves.findIndex(one => one.is(leaf));
  return leaves
    .slice(index + 1)
    .reduce((sum, one) => sum + $sizeOf(one) + 1, after);
}

/** Puts the caret back where $getCaretFromEnd found it. */
export function $selectFromEnd(caret: number): void {
  let rest = caret;
  for (const leaf of $leavesOf($getRoot()).reverse()) {
    const size = $sizeOf(leaf);
    if (rest <= size) {
      if ($isTextNode(leaf)) {
        leaf.select(size - rest, size - rest);
      } else if ($isElementNode(leaf)) {
        leaf.select();
      } else if (rest === 0) {
        leaf.selectNext(0, 0);
      } else {
        leaf.selectPrevious();
      }
      return;
    }
    rest -= size + 1;
  }
  $getRoot().selectStart();
}

/** The nodes in `node` that hold no other, itself if it is one. */
function $leavesOf(node: LexicalNode): LexicalNode[] {
  return $isElementNode(node) && !node.isEmpty()
    ? node.getChildren().flatMap($leavesOf)
    : [node];
}

/** How many places a caret can move over in a leaf. */
function $sizeOf(leaf: LexicalNode): number {
  return $isTextNode(leaf)
    ? leaf.getTextContentSize()
    : $isElementNode(leaf)
      ? 0
      : 1;
}
