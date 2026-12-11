/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The Workers runtime's `cloudflare:workers` module, typed from the
// importable form of @cloudflare/workers-types. The worker is type checked
// with the DOM types that Lexical's sources need, and the runtime's global
// types redeclare DOM globals (Element, for HTMLRewriter) in ways that
// conflict with them, so the worker imports the runtime types it uses
// instead of loading them as globals (see runtime-globals.d.ts).
declare module 'cloudflare:workers' {
  import {CloudflareWorkersModule} from '@cloudflare/workers-types';
  export = CloudflareWorkersModule;
}
