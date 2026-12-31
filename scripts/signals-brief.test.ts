import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { briefFromPayload, globMatch, normalizeRoute } from './signals-brief.mjs';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/signals/${name}`, import.meta.url), 'utf8'));

type Brief = ReturnType<typeof briefFromPayload> & {
  reason?: string;
  flow?: string;
  zone?: string;
  flowFile?: string;
  instructions?: string;
  verifySkill?: string;
};

function briefOf(payload: unknown, seenKeys?: string[]): Brief {
  return briefFromPayload(payload, seenKeys ? { seenKeys } : {}) as Brief;
}

test('route globs strip locale prefixes and match nested paths', () => {
  assert.equal(normalizeRoute('https://www.workforceap.org/en/dashboard/ai-tools?x=1'), '/dashboard/ai-tools');
  assert.equal(globMatch('/dashboard/**', '/dashboard/ai-tools'), true);
  assert.equal(globMatch('/admin', '/admin/students'), false);
});

test('nightly portal smoke failure maps to member-home and one agent', () => {
  const brief = briefOf(fixture('nightly-portal-smoke-failure.json'));
  assert.equal(brief.wake, true);
  assert.equal(brief.agents, 1);
  assert.equal(brief.dedupeKey, 'nightly-smoke:Authenticated Portal Smoke');
  assert.equal(brief.flow, 'member-home');
  assert.equal(brief.zone, 'member-portal');
  assert.equal(brief.flowFile, '.cursor/skills/verify/references/features/member-home.md');
  assert.match(brief.instructions ?? '', /exactly one agent/);
  assert.equal(brief.verifySkill, '.cursor/skills/verify/SKILL.md');
});

test('nightly flake that passed on retry stays quiet', () => {
  const brief = briefOf({
    ...fixture('nightly-portal-smoke-failure.json'),
    conclusion: 'success',
    retryPassed: true,
  });
  assert.equal(brief.wake, false);
  assert.equal(brief.reason, 'flake-passed-on-retry');
  assert.equal(brief.agents, 0);
});

test('manual nightly dispatch stays quiet', () => {
  const brief = briefOf({
    ...fixture('nightly-portal-smoke-failure.json'),
    event: 'workflow_dispatch',
  });
  assert.equal(brief.wake, false);
  assert.equal(brief.reason, 'nightly-dispatch');
});

test('new Sentry issue on AI tools maps to the ai-tools flow', () => {
  const brief = briefOf(fixture('sentry-new-issue.json'));
  assert.equal(brief.wake, true);
  assert.equal(brief.agents, 1);
  assert.equal(brief.dedupeKey, 'sentry:555001');
  assert.equal(brief.flow, 'ai-tools');
  assert.equal(brief.zone, 'ai-routes');
  assert.equal(brief.flowFile, '.cursor/skills/verify/references/features/ai-tools.md');
});

test('later Sentry events for the same issue stay quiet', () => {
  const brief = briefOf({
    ...fixture('sentry-new-issue.json'),
    action: 'assigned',
  });
  assert.equal(brief.wake, false);
  assert.equal(brief.reason, 'not-new-sentry-issue');
});

test('Linear bug labeled for this repo maps from the mentioned route', () => {
  const brief = briefOf(fixture('linear-repo-bug.json'));
  assert.equal(brief.wake, true);
  assert.equal(brief.agents, 1);
  assert.equal(brief.dedupeKey, 'linear:WAP-901');
  assert.equal(brief.zone, 'employer-portal');
  assert.ok(['employer-jobs', 'employer-sign-in'].includes(brief.flow));
});

test('Linear issue without the repo label stays quiet', () => {
  const payload = fixture('linear-repo-bug.json');
  payload.data.labels = [{ name: 'Bug' }];
  const brief = briefOf(payload);
  assert.equal(brief.wake, false);
  assert.equal(brief.reason, 'linear-not-this-repo');
});

test('failing required CI check on master wakes one factory agent', () => {
  const brief = briefOf(fixture('ci-master-required-failure.json'));
  assert.equal(brief.wake, true);
  assert.equal(brief.agents, 1);
  assert.equal(brief.dedupeKey, 'ci-master:Typecheck & Build:999295fc3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(brief.zone, 'lint-factory');
});

test('failing CI on a pull request stays quiet', () => {
  const payload = fixture('ci-master-required-failure.json');
  payload.check_run.check_suite.head_branch = 'cursor/example';
  const brief = briefOf(payload);
  assert.equal(brief.wake, false);
  assert.equal(brief.reason, 'ci-not-master');
});

test('duplicate dedupe keys stay quiet', () => {
  const first = briefOf(fixture('sentry-new-issue.json'));
  const second = briefOf({
    ...fixture('sentry-new-issue.json'),
    seenKeys: [first.dedupeKey],
  });
  assert.equal(first.wake, true);
  assert.equal(second.wake, false);
  assert.equal(second.reason, 'duplicate');
});

test('proof:smoke failure uses the failed flow when present', () => {
  const brief = briefOf({
    source: 'proof-smoke',
    suite: 'proof:smoke',
    conclusion: 'failure',
    failedFlows: ['ai-tools'],
    failedRoutes: ['/dashboard/ai-tools'],
  });
  assert.equal(brief.wake, true);
  assert.equal(brief.flow, 'ai-tools');
  assert.equal(brief.zone, 'ai-routes');
  assert.equal(brief.dedupeKey, 'proof-smoke:ai-tools');
});

test('CLI prints the brief from stdin and the workflow stays dispatch-only', () => {
  const result = spawnSync(process.execPath, ['scripts/signals-brief.mjs'], {
    encoding: 'utf8',
    input: readFileSync(new URL('./fixtures/signals/nightly-portal-smoke-failure.json', import.meta.url)),
  });
  assert.equal(result.status, 0, result.stderr);
  const brief = JSON.parse(result.stdout);
  assert.equal(brief.wake, true);
  assert.equal(brief.agents, 1);

  const workflow = parse(readFileSync(new URL('../.github/workflows/signals-nightly-brief.yml', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const dumped = JSON.stringify(workflow);
  assert.equal(dumped.includes('secrets.'), false);
  assert.equal(workflow.permissions.contents, 'read');
  assert.equal(workflow.jobs.brief.steps.some((step: { uses?: string }) => /github-script|cursor|slack/i.test(step.uses ?? '')), false);
});
