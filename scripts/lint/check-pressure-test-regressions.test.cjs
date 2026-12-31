'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('./check-pressure-test-regressions.mjs');
const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures/pressure-test', name), 'utf8');
const routePath = (...parts) => parts.join('/');

test('url rule flags z.string().url() and names httpUrl', async () => {
  const { scanUrlSource, MESSAGES } = await load();
  const bad = scanUrlSource(routePath('app', 'api', 'example', 'route.ts'), fixture('url-bad.txt'));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'url');
  assert.match(bad[0].message, /httpUrl/);
  assert.equal(bad[0].message, MESSAGES.url);
  assert.deepEqual(scanUrlSource(routePath('app', 'api', 'example', 'route.ts'), fixture('url-good.txt')), []);
});

test('ai rule flags a session-only model route and accepts denyUnlessMemberAiSelfServe', async () => {
  const { scanAiSource } = await load();
  const aiRoute = routePath('app', 'api', 'ai', 'cover-letter', 'route.ts');
  const bad = scanAiSource(aiRoute, fixture('ai-bad.txt'));
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /denyUnlessMemberAiSelfServe/);
  assert.deepEqual(scanAiSource(aiRoute, fixture('ai-good.txt')), []);
});

test('cap rule flags findMany take whose length becomes a total', async () => {
  const { scanCapSource } = await load();
  const capFile = routePath('lib', 'attention', 'admin.ts');
  const bad = scanCapSource(capFile, fixture('cap-bad.txt'));
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /SQL count/);
  assert.deepEqual(scanCapSource(capFile, fixture('cap-good.txt')), []);
});

test('quota rule flags count-then-create without a lock', async () => {
  const { scanQuotaSource } = await load();
  const quotaFile = routePath('app', 'api', 'apply', 'signup', 'route.ts');
  const bad = scanQuotaSource(quotaFile, fixture('quota-bad.txt'));
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /FOR UPDATE/);
  assert.deepEqual(scanQuotaSource(quotaFile, fixture('quota-good.txt')), []);
});

test('cron rule flags send-before-claim and accepts an emailedAt claim', async () => {
  const { scanCronSource } = await load();
  const cronFile = routePath('app', 'api', 'cron', 'weekly-recap', 'route.ts');
  const bad = scanCronSource(cronFile, fixture('cron-bad.txt'));
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /emailedAt/);
  assert.deepEqual(scanCronSource(cronFile, fixture('cron-good.txt')), []);
});

test('portal rule flags a segment missing from PORTAL_PATHS', async () => {
  const { parsePathList, MESSAGES } = await load();
  const paths = parsePathList(fixture('portal-middleware-bad.txt'), 'PORTAL_PATHS');
  assert.deepEqual(paths, ['/dashboard']);
  assert.equal(paths.includes('/leader'), false);
  assert.match(MESSAGES.portal, /PORTAL_PATHS/);
});

test('repository sources only keep allowlisted pressure-test violations', async () => {
  const { scanRepo, summarize } = await load();
  const root = path.resolve(__dirname, '..', '..');
  const findings = scanRepo(root);
  const summary = summarize(findings);
  for (const row of summary) {
    assert.equal(row.open, 0, `${row.rule} still has ${row.open} open finding(s)`);
    assert.ok(row.violations >= row.allowlisted);
  }
});
