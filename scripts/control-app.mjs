#!/usr/bin/env node
/**
 * control-app — drive WorkforceAP in Playwright and save proof.
 *
 *   node scripts/control-app.mjs doctor
 *   node scripts/control-app.mjs map
 *   node scripts/control-app.mjs open <flow> [--out dir]
 *   node scripts/control-app.mjs record <flow> [--out dir]
 *   node scripts/control-app.mjs smoke [--out dir]
 *
 * Flows are listed in scripts/control-app-flows.json.
 * Signed-in flows use PLAYWRIGHT_STORAGE_STATE when set. Otherwise they sign in
 * with the seeded proof account for that role. Without a proof environment,
 * `open` records the sign-in gate and exits 2 so a login redirect cannot be
 * called a completed signed-in proof.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const ROOT = process.cwd();
const FLOWS = JSON.parse(readFileSync(join(ROOT, 'scripts/control-app-flows.json'), 'utf8'));
const ACCOUNTS = JSON.parse(readFileSync(join(ROOT, 'scripts/proof-accounts.json'), 'utf8'));
const BASE = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';

function usage() {
  console.log(`control-app

  doctor                 Check the app answers and the flow map loads
  map                    Print the flow map
  open <flow> [--out d]  Open one flow and save a screenshot
  record <flow> [--out d] Open one flow and save a short video
  smoke [--out d]        Run every flow headless; exit non-zero on any failure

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
    proofAccounts: Object.keys(ACCOUNTS),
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

async function dismissCookies(page) {
  const decline = page.getByRole('button', { name: /decline|reject|necessary/i }).first();
  if (await decline.isVisible().catch(() => false)) await decline.click().catch(() => {});
}

async function signIn(page, role) {
  const account = ACCOUNTS[role];
  if (!account) throw new Error(`No proof account for role ${role}`);
  await page.goto(`/login?redirectTo=${encodeURIComponent(account.home)}`, { waitUntil: 'networkidle', timeout: 60000 });
  await dismissCookies(page);
  const email = page.locator('#email');
  const password = page.locator('#password');
  await email.waitFor({ state: 'visible', timeout: 30000 });
  await email.click();
  await email.fill('');
  await email.pressSequentially(account.email, { delay: 10 });
  await password.click();
  await password.fill('');
  await password.pressSequentially(account.password, { delay: 10 });
  const loginResponse = page.waitForResponse((res) => res.url().includes('/api/auth/login') && res.request().method() === 'POST', { timeout: 30000 });
  await page.locator('button[type="submit"]').click();
  const posted = await loginResponse.catch(() => null);
  await page.waitForURL((url) => !/\/login/.test(url.pathname), { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(500);
  if (/\/login/.test(new URL(page.url()).pathname)) {
    const alert = await page.locator('#login-error, #email-error, #password-error').first().textContent().catch(() => '');
    throw new Error(`Sign-in as ${role} stayed on the login page${posted ? ` (HTTP ${posted.status()})` : ''}${alert ? `: ${alert}` : ''}`);
  }
}

async function drive(flow, outDir, record) {
  mkdirSync(outDir, { recursive: true });
  const storageState = process.env.PLAYWRIGHT_STORAGE_STATE;
  const wantsAuth = Boolean(flow.auth);
  const canSeedSignIn = Boolean(flow.role && ACCOUNTS[flow.role]);

  const browser = await chromium.launch();
  const context = await browser.newContext({
    baseURL: BASE,
    storageState: wantsAuth && storageState ? storageState : undefined,
    recordVideo: record ? { dir: outDir, size: { width: 1280, height: 720 } } : undefined,
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();
  let signInError = null;
  if (wantsAuth && !storageState && canSeedSignIn) {
    try {
      await signIn(page, flow.role);
    } catch (err) {
      signInError = err instanceof Error ? err.message : String(err);
    }
  } else if (wantsAuth && !storageState) {
    console.error(`${flow.id} needs a signed-in session. Set PLAYWRIGHT_STORAGE_STATE or start npm run proof:env. Capturing the sign-in gate only.`);
  }

  const steps = Array.isArray(flow.steps) && flow.steps.length ? flow.steps : [flow.path];
  let response = null;
  if (!signInError) {
    for (const step of steps) {
      response = await page.goto(step, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForLoadState('load').catch(() => {});
      await dismissCookies(page);
      await page.getByRole('button', { name: /skip setup|not now/i }).first().click({ timeout: 1500 }).catch(() => {});
      await page.getByText(/Loading your chapter|Loading application tracker/i).first().waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
      await page.waitForFunction(() => (document.body?.innerText || '').trim().length > 40, { timeout: 20000 }).catch(() => {});
      if (flow.reveal) await page.getByText(String(flow.reveal).replace(/^text=/, '')).first().scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(800);
    }
  }
  const shot = join(outDir, `${flow.id}.png`);
  await page.screenshot({ path: shot, fullPage: true, timeout: 60000 });
  const landed = page.url();
  const gated = wantsAuth && /\/login/.test(landed);
  const expectPath = flow.expectPath || flow.path;
  const pathOk = !expectPath || landed.includes(expectPath) || (!wantsAuth && landed.includes(flow.path.replace(/^\/en/, '')));
  const failed = Boolean(signInError) || gated || (wantsAuth && !pathOk) || ((response?.status() ?? 0) >= 500);
  const evidence = {
    flow: flow.id,
    role: flow.role ?? null,
    path: flow.path,
    steps,
    status: response?.status() ?? null,
    landed,
    screenshot: shot,
    gated,
    signInError,
    ok: !failed,
    recordedAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, `${flow.id}.json`), JSON.stringify(evidence, null, 2));
  await context.close();
  await browser.close();
  console.log(JSON.stringify(evidence, null, 2));
  return evidence;
}

async function smoke(outDir) {
  mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const flow of FLOWS.flows) {
    try {
      results.push(await drive(flow, outDir, true));
    } catch (err) {
      const evidence = { flow: flow.id, ok: false, error: err instanceof Error ? err.message : String(err) };
      writeFileSync(join(outDir, `${flow.id}.json`), JSON.stringify(evidence, null, 2));
      results.push(evidence);
      console.error(JSON.stringify(evidence, null, 2));
    }
  }
  const failed = results.filter((row) => !row.ok);
  const summary = { total: results.length, failed: failed.length, failures: failed.map((row) => row.flow) };
  writeFileSync(join(outDir, 'smoke.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (failed.length) process.exit(1);
}

const argv = process.argv.slice(2);
const command = argv[0];
const outFlag = argv.indexOf('--out');
const outDir = outFlag >= 0 ? argv[outFlag + 1] : join(ROOT, 'tmp', 'control-app');
const flowId = command === 'open' || command === 'record' ? argv[1] : null;

if (!command || command === '--help' || command === 'help') {
  usage();
  process.exit(0);
}

if (command === 'doctor') {
  await doctor();
} else if (command === 'map') {
  console.log(JSON.stringify(FLOWS, null, 2));
} else if (command === 'smoke') {
  await smoke(outDir);
} else if (command === 'open' || command === 'record') {
  if (!flowId) {
    usage();
    process.exit(1);
  }
  const evidence = await drive(findFlow(flowId), outDir, command === 'record');
  if (!evidence.ok) process.exit(evidence.gated ? 2 : 1);
} else {
  usage();
  process.exit(1);
}
