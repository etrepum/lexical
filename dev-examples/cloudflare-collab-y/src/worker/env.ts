/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

import type {
  D1Database,
  DurableObjectNamespace,
} from '@cloudflare/workers-types';

import {type RecordRoom} from './RecordRoom';

/** The bindings wrangler.jsonc declares. */
export interface Env {
  readonly DB: D1Database;
  readonly RECORDS: DurableObjectNamespace<RecordRoom>;
  /** Signs session cookies: `.dev.vars` locally, a secret when deployed. */
  readonly SESSION_SECRET: string;
}
