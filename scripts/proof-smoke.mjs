#!/usr/bin/env node
/**
 * Nightly-friendly proof smoke. Starts the local proof environment if needed,
 * runs every control-app flow headless, and exits non-zero on any failure.
 *
 *   npm run proof:smoke
 *
 * Not a required CI check. See docs/SOFTWARE_FACTORY.md for how to schedule it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILE = join(ROOT, '.local-proof', 'state.json');
const BASE = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3100';

async function appUp() {
  try {
    const res = await fetch(new URL('/en/login', BASE), { redirect: 'manual' });
    return res.status > 0 && res.status < 500;
  } catch {
    return false;
  }
}

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, PLAYWRIGHT_BASE_URL: BASE, ...extraEnv },
    stdio: 'inherit',
  });
}

const alreadyUp = await appUp();
let startedHere = false;
if (!alreadyUp) {
  const boot = run(['scripts/proof-env.mjs']);
  if (boot.status !== 0) process.exit(boot.status ?? 1);
  startedHere = true;
}

const smoke = run(['scripts/control-app.mjs', 'smoke', '--out', process.env.PROOF_SMOKE_OUT || 'tmp/proof-smoke']);
const code = smoke.status ?? 1;

if (startedHere && process.env.PROOF_SMOKE_KEEP !== '1') {
  run(['scripts/proof-env.mjs', 'down']);
}

if (!alreadyUp && !existsSync(STATE_FILE) && code === 0) {
  // Environment was torn down after a successful run; that is expected.
}
if (existsSync(join(ROOT, 'tmp/proof-smoke/smoke.json'))) {
  const summary = JSON.parse(readFileSync(join(ROOT, 'tmp/proof-smoke/smoke.json'), 'utf8'));
  if (summary.failed) process.exit(1);
}
process.exit(code);
