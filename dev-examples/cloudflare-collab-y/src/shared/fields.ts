/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The fields of a record, shared by the page and the Worker. Each field is a
// Lexical editor bound to its own root of the record's Yjs document, so one
// document (one Durable Object, one WebSocket) holds the whole record.

import {PlainTextExtension} from '@lexical/plain-text';
import {RichTextExtension} from '@lexical/rich-text';
import {type AnyLexicalExtensionArgument, type LexicalWarning} from 'lexical';

import {type Role} from './policy';

/**
 * The version of the fields' node classes and their stored fields. Bump it
 * when a field's extensions add, remove or change a node class, so that a
 * page still running older code opens documents the newer code wrote read
 * only instead of editing what it cannot read in full.
 */
export const SCHEMA_VERSION = 1;

export interface FieldDefinition {
  /** The name of the field's root in the record's Yjs document. */
  readonly root: string;
  readonly label: string;
  /** The extensions that define the field's editor (its node classes). */
  readonly extensions: readonly AnyLexicalExtensionArgument[];
  /** A one-line field: Enter does nothing. */
  readonly singleLine: boolean;
  /** The longest text it holds, in UTF-16 code units (null: any). */
  readonly maxLength: number | null;
}

export const FIELDS: readonly FieldDefinition[] = [
  {
    extensions: [PlainTextExtension],
    label: 'Name',
    maxLength: 100,
    root: 'name',
    singleLine: true,
  },
  {
    extensions: [RichTextExtension],
    label: 'Description',
    maxLength: null,
    root: 'description',
    singleLine: false,
  },
  {
    extensions: [RichTextExtension],
    label: 'Notes',
    maxLength: null,
    root: 'notes',
    singleLine: false,
  },
];

// A field added here is seeded by the room in older records too, when it
// loads them (RecordRoom.seedMissing): a page that opened one first would
// seed the new root itself, which its user may not be allowed to, and two
// pages at once would each write their own initial paragraph.

/** How @lexical/y/headless reads `field` in a record's document. */
export function headlessConfig(field: FieldDefinition) {
  return {
    extensions: field.extensions,
    onWarn: (warning: LexicalWarning) =>
      console.warn(`[${field.root}] ${warning.message} (${warning.code})`),
    root: field.root,
    schemaVersion: SCHEMA_VERSION,
  };
}

/** The field the list shows as each record's summary. */
export const SUMMARY_FIELD = 'description';

/** The field whose text is the record's name in the index. */
export const NAME_FIELD = 'name';

/** The longest name or summary stored in the index, in UTF-16 code units. */
export const INDEX_TEXT_LENGTH = 200;

/** A record id: 16 to 64 letters, digits, `-` and `_`. */
export function isRecordId(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

/** A row of the record list (`GET /api/records`). */
export interface RecordSummary {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  /** Milliseconds since the epoch. */
  readonly updatedAt: number;
}

/** The roots of a record's document: one per field. */
export const ROOTS: readonly string[] = FIELDS.map(field => field.root);

/** A signed-in user (see src/worker/session.ts). */
export interface Session {
  /** Random, made at sign-in. */
  readonly id: string;
  /** What the user typed: shown beside their cursor and their edits. */
  readonly name: string;
  /** What they may do (see policy.ts). */
  readonly role: Role;
}

/** The longest name a session keeps, in UTF-16 code units. */
export const SESSION_NAME_LENGTH = 40;
