/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// The runtime globals the worker uses beyond the DOM's (see
// cloudflare-workers.d.ts).
import type * as Workers from '@cloudflare/workers-types';

declare global {
  const WebSocketPair: typeof Workers.WebSocketPair;
  interface ResponseInit {
    /** The client end of a WebSocketPair, for a 101 response. */
    webSocket?: Workers.WebSocket | null;
  }
}
