#!/usr/bin/env node
/**
 * Turn one signal payload into the brief a single verify agent would get.
 * Reads JSON on stdin. Prints JSON on stdout. Does not call Sentry, Linear,
 * Slack, Vercel, or GitHub, and does not start an agent.
 *
 *   echo '{"source":"nightly-smoke",...}' | node scripts/signals-brief.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_PATH = path.join(ROOT, '.cursor/signals/map.json');

const LOCALE_PREFIX = /^\/[a-z]{2}(?=\/|$)/i;

export function loadMap(mapPath = MAP_PATH) {
  return JSON.parse(readFileSync(mapPath, 'utf8'));
}

export function briefFromPayload(payload, options = {}) {
  const map = options.map ?? loadMap(options.mapPath);
  const root = options.root ?? ROOT;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return quiet('invalid-payload', null, 'Payload must be a JSON object.');
  }

  const signal = normalize(payload);
  const seen = new Set(
    [...(options.seenKeys ?? []), ...(payload.seenKeys ?? []), ...(payload.context?.seenKeys ?? [])].map(String),
  );

  const decision = decide(signal, map);
  if (!decision.wake) {
    return { ...decision, signal: summarize(signal) };
  }
  if (seen.has(decision.dedupeKey)) {
    return {
      ...quiet('duplicate', decision.dedupeKey, 'An agent was already briefed for this dedupe key.'),
      signal: summarize(signal),
    };
  }

  const mapped = mapTarget(signal, map);
  const flow = resolveFlow(mapped.flow, map, root);
  return {
    wake: true,
    agents: 1,
    dedupeKey: decision.dedupeKey,
    source: signal.source,
    zone: mapped.zone,
    flow: flow.id,
    flowFile: flow.file,
    flowFilePresent: flow.present,
    fallbackFlow: flow.fallback,
    verifySkill: map.verifySkill,
    proofBar: map.proofBar,
    payload: summarize(signal),
    instructions: [
      'Wake exactly one agent.',
      `Read ${map.verifySkill}.`,
      `Drive ${flow.file}.`,
      `Stay inside zone ${mapped.zone}.`,
      map.proofBar,
      'Do not start a second agent for the same dedupe key.',
    ].join(' '),
  };
}

function decide(signal, map) {
  switch (signal.source) {
    case 'nightly-smoke':
      return decideNightly(signal);
    case 'proof-smoke':
      return decideProofSmoke(signal);
    case 'sentry':
      return decideSentry(signal);
    case 'linear':
      return decideLinear(signal, map);
    case 'ci':
      return decideCi(signal, map);
    default:
      return quiet('unknown-source', null, 'Payload is not a recognized signal.');
  }
}

function decideNightly(signal) {
  const key = `nightly-smoke:${signal.suite || signal.workflow || 'unknown'}`;
  if (signal.retryPassed || signal.flaky) {
    return quiet('flake-passed-on-retry', key, 'The suite passed on retry.');
  }
  if (signal.event && signal.event !== 'schedule') {
    return quiet('nightly-dispatch', key, 'Manual dispatches do not open nightly work.');
  }
  if (!isFailure(signal.conclusion)) {
    return quiet('not-a-failure', key, 'The nightly suite did not fail.');
  }
  return { wake: true, dedupeKey: key };
}

function decideProofSmoke(signal) {
  const failed = (signal.failedFlows ?? []).slice().sort().join(',') || 'suite';
  const key = `proof-smoke:${failed}`;
  if (signal.retryPassed || signal.flaky) {
    return quiet('flake-passed-on-retry', key, 'proof:smoke passed on retry.');
  }
  if (!isFailure(signal.conclusion) && signal.exitCode === 0) {
    return quiet('not-a-failure', key, 'proof:smoke passed.');
  }
  if (!isFailure(signal.conclusion) && signal.exitCode == null && !(signal.failedFlows ?? []).length) {
    return quiet('not-a-failure', key, 'proof:smoke passed.');
  }
  return { wake: true, dedupeKey: key };
}

function decideSentry(signal) {
  const issueId = signal.issueId || signal.fingerprint || 'unknown';
  const key = `sentry:${issueId}`;
  if (signal.retryPassed || signal.flaky) {
    return quiet('flake-passed-on-retry', key, 'The Sentry event was marked transient.');
  }
  const status = String(signal.status || '').toLowerCase();
  if (status === 'resolved' || status === 'ignored') {
    return quiet('sentry-closed', key, 'The Sentry issue is resolved or ignored.');
  }
  const action = String(signal.action || '').toLowerCase();
  if (action && !['created', 'new', ''].includes(action)) {
    return quiet('not-new-sentry-issue', key, 'Only a newly created Sentry issue wakes an agent.');
  }
  if (signal.isNew === false) {
    return quiet('not-new-sentry-issue', key, 'Only a newly created Sentry issue wakes an agent.');
  }
  return { wake: true, dedupeKey: key };
}

function decideLinear(signal, map) {
  const key = `linear:${signal.identifier || signal.issueId || 'unknown'}`;
  const labels = (signal.labels ?? []).map((label) => String(label).toLowerCase());
  const bugLabels = map.bugLabels.map((label) => label.toLowerCase());
  const repoLabels = map.repoLabels.map((label) => label.toLowerCase());
  if (!labels.some((label) => bugLabels.includes(label))) {
    return quiet('linear-not-bug', key, 'Linear issue is not labeled as a bug.');
  }
  if (!labels.some((label) => repoLabels.includes(label))) {
    return quiet('linear-not-this-repo', key, 'Linear bug is not labeled for this repository.');
  }
  const state = String(signal.state || signal.action || '').toLowerCase();
  if (['canceled', 'cancelled', 'completed', 'done'].includes(state)) {
    return quiet('linear-closed', key, 'Linear issue is already closed.');
  }
  return { wake: true, dedupeKey: key };
}

function decideCi(signal, map) {
  const check = signal.checkName || 'unknown';
  const key = `ci-master:${check}:${signal.sha || 'unknown'}`;
  if (signal.retryPassed || signal.flaky) {
    return quiet('flake-passed-on-retry', key, 'The CI check passed on retry.');
  }
  const branch = String(signal.branch || '').replace(/^refs\/heads\//, '');
  if (branch !== 'master') {
    return quiet('ci-not-master', key, 'Only a failing required check on master wakes an agent.');
  }
  if (signal.event === 'pull_request') {
    return quiet('ci-pr-check', key, 'Pull request CI stays with the PR.');
  }
  if (!map.requiredMasterChecks.includes(check)) {
    return quiet('ci-not-required', key, 'The failing check is not a required master check.');
  }
  if (!isFailure(signal.conclusion)) {
    return quiet('not-a-failure', key, 'The CI check did not fail.');
  }
  return { wake: true, dedupeKey: key };
}

function mapTarget(signal, map) {
  if (signal.source === 'ci' && signal.checkName && map.checks[signal.checkName]) {
    const fromPath = firstPathMatch(signal.paths, map);
    return fromPath ?? map.checks[signal.checkName];
  }
  const fromRoute = firstRouteMatch(signal.routes, map);
  if (fromRoute) return fromRoute;
  const fromTx = firstTransactionMatch(signal.transactions, map);
  if (fromTx) return fromTx;
  const fromPath = firstPathMatch(signal.paths, map);
  if (fromPath) return fromPath;
  if (signal.flow && map.defaults.fallbackFlows[signal.flow]) {
    return { flow: signal.flow, zone: zoneForFlow(signal.flow, map) };
  }
  if (signal.flow) {
    return { flow: signal.flow, zone: zoneForFlow(signal.flow, map) };
  }
  if (signal.suite && map.suites[signal.suite]) {
    return map.suites[signal.suite];
  }
  return { flow: map.defaults.flow, zone: map.defaults.zone };
}

function zoneForFlow(flow, map) {
  for (const rule of [...map.routes, ...map.paths, ...map.transactions]) {
    if (rule.flow === flow) return rule.zone;
  }
  for (const suite of Object.values(map.suites)) {
    if (suite.flow === flow) return suite.zone;
  }
  return map.defaults.zone;
}

function resolveFlow(flowId, map, root) {
  const intended = path.posix.join(map.flowDir, `${flowId}.md`);
  if (existsSync(path.join(root, intended))) {
    return { id: flowId, file: intended, present: true, fallback: null };
  }
  const fallbackId = map.defaults.fallbackFlows[flowId] ?? map.defaults.flow;
  const fallbackFile = path.posix.join(map.flowDir, `${fallbackId}.md`);
  return {
    id: fallbackId,
    file: fallbackFile,
    present: existsSync(path.join(root, fallbackFile)),
    fallback: flowId,
  };
}

function firstRouteMatch(routes, map) {
  for (const route of routes ?? []) {
    const normalized = normalizeRoute(route);
    for (const rule of map.routes) {
      if (globMatch(rule.glob, normalized)) return rule;
    }
  }
  return null;
}

function firstTransactionMatch(transactions, map) {
  for (const transaction of transactions ?? []) {
    const value = String(transaction);
    for (const rule of map.transactions) {
      if (value === rule.match || value.startsWith(`${rule.match} `) || value.includes(rule.match)) {
        return rule;
      }
    }
    const route = normalizeRoute(value.replace(/^[A-Z]+\s+/, ''));
    const fromRoute = firstRouteMatch([route], map);
    if (fromRoute) return fromRoute;
  }
  return null;
}

function firstPathMatch(paths, map) {
  for (const file of paths ?? []) {
    const normalized = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
    for (const rule of map.paths) {
      if (globMatch(rule.glob, normalized)) return rule;
    }
  }
  return null;
}

export function normalizeRoute(route) {
  if (!route) return '';
  let value = String(route).trim();
  try {
    if (/^https?:\/\//i.test(value)) value = new URL(value).pathname;
  } catch {
    // Keep the raw value when it is not a URL.
  }
  value = value.split('?')[0].split('#')[0];
  if (!value.startsWith('/')) value = `/${value}`;
  value = value.replace(LOCALE_PREFIX, '') || '/';
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value;
}

export function globMatch(glob, value) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE::/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function normalize(payload) {
  if (payload.source) return normalizeExplicit(payload);
  if (isSentry(payload)) return normalizeSentry(payload);
  if (isLinear(payload)) return normalizeLinear(payload);
  if (payload.check_run || payload.workflow_run || payload.source === 'ci') return normalizeGithub(payload);
  if (payload.proofSmoke || payload.command === 'proof:smoke') return normalizeProofSmoke(payload);
  return { source: 'unknown', raw: payload };
}

function normalizeExplicit(payload) {
  return {
    source: payload.source,
    suite: payload.suite,
    workflow: payload.workflow,
    conclusion: payload.conclusion ?? payload.result ?? payload.status,
    event: payload.event,
    retryPassed: Boolean(payload.retryPassed),
    flaky: Boolean(payload.flaky) || payload.status === 'flaky',
    failedFlows: payload.failedFlows ?? payload.failed_flows ?? [],
    exitCode: payload.exitCode,
    routes: collect(payload.routes, payload.route, payload.failedRoutes, payload.url, payload.culprit),
    transactions: collect(payload.transactions, payload.transaction),
    paths: collect(payload.paths, payload.path, payload.files),
    flow: payload.flow,
    action: payload.action,
    status: payload.status ?? payload.state,
    state: payload.state,
    isNew: payload.isNew,
    issueId: payload.issueId ?? payload.issue_id ?? payload.id,
    identifier: payload.identifier,
    fingerprint: payload.fingerprint,
    labels: labelNames(payload.labels),
    checkName: payload.checkName ?? payload.check_name ?? payload.name,
    branch: payload.branch ?? payload.head_branch,
    sha: payload.sha ?? payload.head_sha,
  };
}

function normalizeSentry(payload) {
  const issue = payload.data?.issue ?? payload.issue ?? payload.data ?? {};
  const event = payload.data?.event ?? payload.event ?? {};
  const tags = tagMap(event.tags ?? issue.tags);
  return {
    source: 'sentry',
    action: payload.action ?? (payload.isNew === false ? 'updated' : 'created'),
    status: issue.status ?? payload.status,
    isNew: payload.action ? payload.action === 'created' : payload.isNew,
    issueId: String(issue.id ?? issue.issue_id ?? payload.id ?? ''),
    fingerprint: issue.fingerprint ?? event.fingerprint,
    routes: collect(issue.culprit, event.culprit, event.request?.url, tags.url, tags.route, issue.permalink),
    transactions: collect(event.transaction, issue.transaction, tags.transaction),
    paths: collect(tags.filename, event.culprit),
    retryPassed: Boolean(payload.retryPassed),
    flaky: Boolean(payload.flaky),
  };
}

function normalizeLinear(payload) {
  const data = payload.data ?? payload;
  return {
    source: 'linear',
    action: payload.action,
    issueId: data.id,
    identifier: data.identifier ?? data.number,
    labels: labelNames(data.labels ?? data.labelIds ?? payload.labels),
    state: data.state?.name ?? data.state?.type ?? data.state ?? payload.state,
    routes: collect(extractRoutes(data.title), extractRoutes(data.description), data.url),
    transactions: [],
    paths: collect(extractPaths(`${data.title ?? ''}\n${data.description ?? ''}`)),
    flow: null,
  };
}

function normalizeGithub(payload) {
  if (payload.workflow_run) {
    const run = payload.workflow_run;
    const name = run.name ?? payload.workflow?.name;
    const nightly = /portal smoke|nightly e2e|public e2e|proof:smoke/i.test(name ?? '');
    return {
      source: nightly ? ( /proof:smoke/i.test(name) ? 'proof-smoke' : 'nightly-smoke') : 'ci',
      suite: name,
      workflow: name,
      conclusion: run.conclusion,
      event: run.event,
      retryPassed: run.conclusion === 'success' && Number(run.run_attempt) > 1,
      flaky: false,
      checkName: name,
      branch: run.head_branch,
      sha: run.head_sha,
      routes: [],
      transactions: [],
      paths: [],
      failedFlows: [],
    };
  }
  const check = payload.check_run ?? payload;
  return {
    source: 'ci',
    checkName: check.name,
    conclusion: check.conclusion ?? check.status,
    branch: check.check_suite?.head_branch ?? payload.branch ?? payload.head_branch,
    sha: check.head_sha ?? payload.sha,
    event: payload.event ?? (check.check_suite?.head_branch === 'master' ? 'push' : undefined),
    retryPassed: Boolean(payload.retryPassed),
    flaky: false,
    routes: [],
    transactions: [],
    paths: collect(payload.paths, payload.files),
    failedFlows: [],
  };
}

function normalizeProofSmoke(payload) {
  return {
    source: 'proof-smoke',
    suite: 'proof:smoke',
    conclusion: payload.conclusion ?? (payload.exitCode ? 'failure' : payload.result),
    exitCode: payload.exitCode,
    retryPassed: Boolean(payload.retryPassed),
    flaky: Boolean(payload.flaky),
    failedFlows: payload.failedFlows ?? payload.failed_flows ?? [],
    flow: (payload.failedFlows ?? payload.failed_flows ?? [])[0],
    routes: collect(payload.routes, payload.failedRoutes),
    transactions: [],
    paths: [],
  };
}

function isSentry(payload) {
  return Boolean(
    payload.data?.issue ||
      payload.issue ||
      payload.platform === 'sentry' ||
      (payload.action && (payload.data?.issue || payload.installation)),
  );
}

function isLinear(payload) {
  return payload.type === 'Issue' || Boolean(payload.data?.identifier) || /^WAP-\d+$/i.test(payload.identifier ?? '');
}

function isFailure(conclusion) {
  const value = String(conclusion ?? '').toLowerCase();
  return value === 'failure' || value === 'failed' || value === 'cancelled' || value === 'timed_out' || value === 'error';
}

function quiet(reason, dedupeKey, detail) {
  return { wake: false, agents: 0, reason, dedupeKey, detail };
}

function summarize(signal) {
  return {
    source: signal.source,
    suite: signal.suite ?? null,
    issueId: signal.issueId ?? null,
    identifier: signal.identifier ?? null,
    checkName: signal.checkName ?? null,
    branch: signal.branch ?? null,
    conclusion: signal.conclusion ?? null,
    routes: signal.routes ?? [],
    transactions: signal.transactions ?? [],
    paths: signal.paths ?? [],
    labels: signal.labels ?? [],
  };
}

function collect(...values) {
  const out = [];
  for (const value of values.flat()) {
    if (value == null || value === '') continue;
    if (Array.isArray(value)) out.push(...collect(...value));
    else out.push(String(value));
  }
  return out;
}

function labelNames(labels) {
  if (!labels) return [];
  return labels.map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean);
}

function tagMap(tags) {
  const out = {};
  if (!tags) return out;
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (Array.isArray(tag) && tag.length >= 2) out[tag[0]] = tag[1];
      else if (tag?.key) out[tag.key] = tag.value;
    }
    return out;
  }
  return { ...tags };
}

function extractRoutes(text) {
  if (!text) return [];
  return [...String(text).matchAll(/\/[a-z0-9_./[\]-]+/gi)].map((match) => match[0].replace(/[.,;:)]+$/, ''));
}

function extractPaths(text) {
  if (!text) return [];
  return [...String(text).matchAll(/\b(?:app|lib|components|scripts|prisma|middleware\.ts)[^\s]*/g)].map((match) =>
    match[0].replace(/[.,;:)]+$/, ''),
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  if (process.argv.includes('--help')) {
    process.stdout.write('Read a signal JSON payload on stdin and print the agent brief.\n');
    return;
  }
  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stderr.write('signals-brief: expected JSON on stdin\n');
    process.exit(2);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`signals-brief: invalid JSON (${error.message})\n`);
    process.exit(2);
  }
  const brief = briefFromPayload(payload);
  process.stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exit(1);
  });
}
