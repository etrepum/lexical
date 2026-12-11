/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

/** Whether `request` asks for a WebSocket (the token is case-insensitive). */
export function isWebSocketUpgrade(request: {
  readonly headers: {get(name: string): string | null};
}): boolean {
  const upgrade = request.headers.get('Upgrade');
  return upgrade !== null && upgrade.toLowerCase() === 'websocket';
}
