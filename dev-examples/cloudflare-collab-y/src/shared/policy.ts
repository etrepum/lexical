/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// Which edits a record accepts: who may change which field, and what a field
// may hold. The room asks before it stores an edit (RecordRoom.checkEdit),
// and refuses it otherwise, whatever client sent it. The page asks too, but
// only so that its users do not run into a refusal: it shows a field read
// only, and stops typing at a limit. An app puts its own rules here.

import {type FieldDefinition, ROOTS, type Session} from './fields';

/** What a user may do. A demo: each user picks one when they sign in. */
export type Role = 'editor' | 'contributor' | 'viewer';

export const ROLES: readonly {readonly role: Role; readonly label: string}[] = [
  {label: 'Editor: every field', role: 'editor'},
  {label: 'Contributor: notes only', role: 'contributor'},
  {label: 'Viewer: read only', role: 'viewer'},
];

/** The fields each role may change. */
const EDITABLE: Readonly<Record<Role, readonly string[]>> = {
  contributor: ['notes'],
  editor: ROOTS,
  viewer: [],
};

export function isRole(value: unknown): value is Role {
  return ROLES.some(({role}) => role === value);
}

export function mayEdit(role: Role, root: string): boolean {
  return EDITABLE[role].includes(root);
}

/** Whether `role` may change any field: hand edits off, say. */
export function mayEditAny(role: Role): boolean {
  return EDITABLE[role].length > 0;
}

export function mayCreate(role: Role): boolean {
  return role === 'editor';
}

/**
 * The largest document a record may have, encoded, in bytes: well below what
 * a room can hold in memory and send in one message, past which nobody could
 * open the record, not even to delete from it.
 */
export const MAX_RECORD_BYTES = 4 * 1024 * 1024;

/** One field an update changed. */
export interface FieldEdit {
  readonly field: FieldDefinition;
  /** Who sent it, for rules that depend on the user. */
  readonly session: Session;
  /** The field's text with the update. */
  readonly after: string;
  /**
   * The field's text without it. A function: it reads the stored document,
   * which most edits do not need.
   */
  readonly before: () => string;
}

/**
 * Why the field may not hold what the edit leaves in it, or null: shown to
 * the user, and sent as a WebSocket close reason (123 bytes at most).
 *
 * Two users' edits can each keep a rule and break it together (both type
 * the last characters that fit), so a field can already break one: an edit
 * that does not make it worse is accepted, or nobody could repair it.
 */
export function refusalOfContent(edit: FieldEdit): string | null {
  const {after, before, field} = edit;
  if (field.singleLine && after.includes('\n') && !before().includes('\n')) {
    return `${field.label} is one line`;
  }
  if (
    field.maxLength !== null &&
    after.length > field.maxLength &&
    after.length > before().length
  ) {
    return `${field.label} is at most ${field.maxLength} characters`;
  }
  return null;
}
