/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */
// @vitest-environment node

import {$getRoot, $getSelection, type ElementNode} from 'lexical';
import {expect, test} from 'vitest';

import {
  $block,
  $p,
  $selectIn,
  expectConverged,
  setup,
} from '../../utils/harness';

test.each([
  ['another paragraph', 1, 'abc\nZ'],
  ['the line above', 0, 'Xabc\nZ'],
])(
  'a caret on the blank line Shift+Enter leaves stays there when a collaborator types in %s',
  async (_name, block, expected) => {
    const t = await setup(() => $getRoot().append($p('abc'), $p('other')));
    t.b.update(() => {
      ($block([0]) as ElementNode).selectEnd().insertLineBreak();
    });
    await t.sync();
    t.a.update(() => {
      $selectIn([block], 0).insertText('X');
    });
    await t.sync();
    t.b.update(() => $getSelection()!.insertText('Z'));
    await t.sync();
    await expectConverged(t.peers);
    expect(t.a.read(() => $block([0]).getTextContent())).toBe(expected);
  },
);
