/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */
import {cloudflare} from '@cloudflare/vite-plugin';
import {defineConfig} from 'vite';

import lexicalMonorepoPlugin from '../../scripts/vite/lexicalMonorepoPlugin.ts';

// The Cloudflare plugin runs the Worker (src/worker, see wrangler.jsonc) in
// workerd beside the page, in `vite` and `vite preview`, and builds both.
export default defineConfig({
  plugins: [cloudflare(), lexicalMonorepoPlugin()],
  preview: {port: 4329, strictPort: true},
  server: {port: 4329, strictPort: true},
});
