/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

import {spawnSync} from 'node:child_process';
import {appendFileSync, readdirSync} from 'node:fs';
import {chromium, firefox, webkit} from 'playwright';

const browsers =
  process.env.BENCH_VARIANT === 'candidate' && process.platform !== 'darwin'
    ? ['chromium', 'firefox']
    : [];
const start = performance.now();
const install = spawnSync(
  process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
  ['exec', 'playwright', 'install', ...browsers],
  {shell: process.platform === 'win32', stdio: 'inherit'},
);
if (install.status !== 0) {
  process.exit(install.status ?? 1);
}
const installMs = performance.now() - start;
/** @type {Record<string, string>} */
const versions = {};
const smokeStart = performance.now();
const engines =
  process.platform === 'darwin'
    ? {chromium, firefox, webkit}
    : {chromium, firefox};
for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch();
  versions[name] = browser.version();
  const page = await browser.newPage();
  await page.setContent('<input aria-label="value"><output></output>');
  await page.getByRole('textbox', {name: 'value'}).fill('browser benchmark');
  const value = await page.getByRole('textbox').inputValue();
  if (value !== 'browser benchmark') {
    throw new Error(`Unexpected input value in ${name}`);
  }
  await browser.close();
}
const result = {
  arch: process.arch,
  image: process.env.ImageVersion,
  installMs,
  installed: readdirSync(process.env.PLAYWRIGHT_BROWSERS_PATH ?? ''),
  os: process.platform,
  phase: process.env.BENCH_PHASE,
  smokeMs: performance.now() - smokeStart,
  variant: process.env.BENCH_VARIANT,
  versions,
};
console.log(JSON.stringify(result));
appendFileSync('browser-benchmark.jsonl', JSON.stringify(result) + '\n');
