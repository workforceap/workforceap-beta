#!/usr/bin/env node
/**
 * control-app — drive WorkforceAP in Playwright and save proof.
 *
 *   node scripts/control-app.mjs doctor
 *   node scripts/control-app.mjs map
 *   node scripts/control-app.mjs open <flow> [--out dir]
 *   node scripts/control-app.mjs record <flow> [--out dir]
 *
 * Flows are listed in scripts/control-app-flows.json.
 * Authenticated flows need PLAYWRIGHT_STORAGE_STATE. Without it, `open`
 * records the sign-in gate the user actually hits and exits 2 so an agent
 * cannot call that a completed signed-in proof.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const ROOT = process.cwd();
const FLOWS = JSON.parse(readFileSync(join(ROOT, 'scripts/control-app-flows.json'), 'utf8'));
const BASE = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';

function usage() {
  console.log(`control-app

  doctor                 Check the app answers and the flow map loads
  map                    Print the flow map
  open <flow> [--out d]  Open one flow and save a screenshot
  record <flow> [--out d] Open one flow and save a short video

Flows: ${FLOWS.flows.map((flow) => flow.id).join(', ')}`);
}

async function doctor() {
  const url = new URL('/en/login', BASE).toString();
  let status = 0;
  let error = '';
  try {
    const res = await fetch(url, { redirect: 'manual' });
    status = res.status;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const report = {
    baseURL: BASE,
    probe: url,
    status,
    error: error || null,
    flows: FLOWS.flows.length,
    storageState: process.env.PLAYWRIGHT_STORAGE_STATE ?? null,
  };
  console.log(JSON.stringify(report, null, 2));
  if (error || status === 0 || status >= 500) process.exit(1);
}

function findFlow(id) {
  const flow = FLOWS.flows.find((item) => item.id === id);
  if (!flow) {
    console.error(`Unknown flow "${id}". Run: node scripts/control-app.mjs map`);
    process.exit(1);
  }
  return flow;
}

async function drive(flow, outDir, record) {
  mkdirSync(outDir, { recursive: true });
  const storageState = process.env.PLAYWRIGHT_STORAGE_STATE;
  if (flow.auth && !storageState) {
    console.error(`${flow.id} needs a signed-in session. Set PLAYWRIGHT_STORAGE_STATE. Capturing the sign-in gate only.`);
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({
    baseURL: BASE,
    storageState: flow.auth && storageState ? storageState : undefined,
    recordVideo: record ? { dir: outDir, size: { width: 1280, height: 720 } } : undefined,
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();
  const response = await page.goto(flow.path, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(500);
  const shot = join(outDir, `${flow.id}.png`);
  await page.screenshot({ path: shot, fullPage: true });
  const landed = page.url();
  const gated = flow.auth && /\/login/.test(landed);
  const evidence = {
    flow: flow.id,
    path: flow.path,
    status: response?.status() ?? null,
    landed,
    screenshot: shot,
    gated,
    recordedAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, `${flow.id}.json`), JSON.stringify(evidence, null, 2));
  await context.close();
  await browser.close();
  console.log(JSON.stringify(evidence, null, 2));
  if (gated) process.exit(2);
}

const [command, flowId, ...rest] = process.argv.slice(2);
const outFlag = rest.indexOf('--out');
const outDir = outFlag >= 0 ? rest[outFlag + 1] : join(ROOT, 'tmp', 'control-app');

if (!command || command === '--help' || command === 'help') {
  usage();
  process.exit(0);
}

if (command === 'doctor') {
  await doctor();
} else if (command === 'map') {
  console.log(JSON.stringify(FLOWS, null, 2));
} else if (command === 'open' || command === 'record') {
  if (!flowId) {
    usage();
    process.exit(1);
  }
  await drive(findFlow(flowId), outDir, command === 'record');
} else {
  usage();
  process.exit(1);
}
