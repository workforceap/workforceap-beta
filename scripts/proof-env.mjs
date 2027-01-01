#!/usr/bin/env node
/**
 * Seeded local proof environment for control-app.
 *
 *   node scripts/proof-env.mjs          start Postgres, schema, all-role seed, stubs, next
 *   node scripts/proof-env.mjs down     stop processes this script started
 *
 * Reuses the local-preview guard, auth shim and mail sink. Adds Coursera and AI
 * stubs so a proof run never touches production, a preview DB, real email,
 * Coursera, or a paid model. Native Postgres is preferred; Docker is the fallback.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { checkLocalOnly, LocalOnlyGuardError } = require('./lib/local-only-guard.cjs');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = join(ROOT, '.local-proof');
const STATE_FILE = join(STATE_DIR, 'state.json');
const PGDATA = join(STATE_DIR, 'pgdata');
const CONTAINER = 'wap-proof-pg';
const IMAGE = 'postgres:16-alpine';
const isWin = process.platform === 'win32';
const OS_VARS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'USERNAME', 'LANG', 'DOCKER_HOST', 'DOCKER_CONFIG', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];

export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

export function buildProofEnv(osEnv = process.env, file = join(ROOT, '.env.preview.local.example')) {
  const base = {};
  for (const key of OS_VARS) if (osEnv[key] !== undefined) base[key] = osEnv[key];
  return { ...base, ...parseEnvFile(readFileSync(file, 'utf8')) };
}

const log = (msg) => console.log('[proof] ' + msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function run(cmd, args, env, opts = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, env, encoding: 'utf8', ...opts });
}
function must(label, r) {
  if (r.status !== 0) {
    console.error('[proof] ' + label + ' failed (exit ' + r.status + ')\n' + (r.stdout || '').slice(-1500) + '\n' + (r.stderr || '').slice(-1500));
    process.exit(1);
  }
}
const readState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { pids: {} });
const writeState = (s) => { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); };

function killTree(pid) {
  if (!pid) return;
  if (isWin) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } }
}

function startDetached(name, cmd, args, env) {
  mkdirSync(STATE_DIR, { recursive: true });
  const out = openSync(join(STATE_DIR, name + '.log'), 'w');
  const child = spawn(cmd, args, { cwd: ROOT, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  return child.pid;
}

async function waitFor(label, probe, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await probe()) return; } catch { /* retry */ }
    await sleep(1000);
  }
  console.error('[proof] timed out waiting for ' + label);
  process.exit(1);
}

function killListener(port) {
  if (!isWin) {
    const fuser = spawnSync('sh', ['-c', 'command -v fuser >/dev/null && fuser -k ' + port + '/tcp'], { encoding: 'utf8' });
    if (fuser.status === 0) return (fuser.stdout || '').trim().split(/\s+/).filter(Boolean).map(Number);
    const ss = spawnSync('sh', ['-c', "ss -ltnp | awk '$4 ~ /:" + port + "$/ { print $NF }'"], { encoding: 'utf8' });
    const pids = [...String(ss.stdout || '').matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    for (const pid of pids) killTree(pid);
    return pids;
  }
  return [];
}

function pgBin(name) {
  const candidates = [
    `/usr/lib/postgresql/16/bin/${name}`,
    `/usr/lib/postgresql/17/bin/${name}`,
    name,
  ];
  for (const bin of candidates) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

async function startNativePostgres(env, port) {
  const initdb = pgBin('initdb');
  const pgCtl = pgBin('pg_ctl');
  const psql = pgBin('psql');
  if (!initdb || !pgCtl || !psql) return false;
  mkdirSync(STATE_DIR, { recursive: true });
  if (!existsSync(join(PGDATA, 'PG_VERSION'))) {
    log('initializing native Postgres in .local-proof/pgdata');
    must('initdb', run(initdb, ['-D', PGDATA, '--auth=trust', '--username=postgres', '--no-instructions'], env));
  }
  const status = run(pgCtl, ['-D', PGDATA, 'status'], env);
  if (status.status !== 0) {
    log('starting native Postgres on 127.0.0.1:' + port);
    must('pg_ctl start', run(pgCtl, ['-D', PGDATA, '-l', join(STATE_DIR, 'postgres.log'), '-o', `-p ${port} -h 127.0.0.1 -k ${STATE_DIR}`, 'start'], env));
  }
  await waitFor('postgres', () => run(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-c', 'SELECT 1'], { ...env, PGHOST: '127.0.0.1' }).status === 0, 30000);
  run(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-c', "SELECT 1 FROM pg_database WHERE datname = 'wap_preview'"], env);
  const exists = run(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname='wap_preview'"], env);
  if (!String(exists.stdout || '').includes('1')) {
    must('createdb', run(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-c', 'CREATE DATABASE wap_preview'], env));
  }
  run(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-c', "ALTER USER postgres PASSWORD 'preview_local_only'"], env);
  return true;
}

async function startDockerPostgres(env, port) {
  if (run('docker', ['info', '--format', '{{.ServerVersion}}'], process.env).status !== 0) return false;
  run('docker', ['rm', '-f', CONTAINER], process.env, { stdio: 'ignore' });
  log('starting Docker Postgres on 127.0.0.1:' + port);
  must('docker run', run('docker', ['run', '-d', '--name', CONTAINER, '-p', '127.0.0.1:' + port + ':5432',
    '-e', 'POSTGRES_PASSWORD=preview_local_only', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_DB=wap_preview', IMAGE], process.env));
  await waitFor('postgres', () => run('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-d', 'wap_preview'], process.env).status === 0, 60000);
  await sleep(1500);
  return true;
}

async function down() {
  const state = readState();
  const env = existsSync(join(ROOT, '.env.preview.local.example')) ? buildProofEnv() : process.env;
  const portOf = {
    web: Number(env.PREVIEW_WEB_PORT || 3100),
    authShim: Number(env.PREVIEW_AUTH_PORT || 54331),
    mailSink: Number(env.PREVIEW_MAIL_PORT || 54332),
    coursera: Number(env.PREVIEW_COURSERA_PORT || 54333),
    ai: Number(env.PREVIEW_AI_PORT || 54334),
  };
  for (const [name, pid] of Object.entries(state.pids || {})) {
    log('stopping ' + name + ' (pid ' + pid + ')');
    killTree(pid);
  }
  for (const [name, port] of Object.entries(portOf)) {
    const pids = killListener(port);
    log(pids.length ? 'stopped ' + name + ' listener on port ' + port : name + ' port ' + port + ' free');
  }
  const pgCtl = pgBin('pg_ctl');
  if (pgCtl && existsSync(PGDATA)) run(pgCtl, ['-D', PGDATA, 'stop', '-m', 'fast'], env, { stdio: 'ignore' });
  run('docker', ['rm', '-f', CONTAINER], process.env, { stdio: 'ignore' });
  rmSync(STATE_FILE, { force: true });
  log('down complete');
}

async function up() {
  const t0 = Date.now();
  const env = buildProofEnv();
  const ports = {
    db: Number(env.PREVIEW_DB_PORT),
    auth: Number(env.PREVIEW_AUTH_PORT),
    mail: Number(env.PREVIEW_MAIL_PORT),
    coursera: Number(env.PREVIEW_COURSERA_PORT),
    ai: Number(env.PREVIEW_AI_PORT),
  };
  const verdict = checkLocalOnly(env, { ports });
  if (!verdict.ok) { console.error(new LocalOnlyGuardError(verdict).message); process.exit(2); }
  log('guard OK. Using the local proof database, auth shim, mail sink, Coursera stub and AI stub.');

  await down();

  const native = await startNativePostgres(env, ports.db);
  const docker = native ? false : await startDockerPostgres(env, ports.db);
  if (!native && !docker) {
    console.error('[proof] Need local Postgres (initdb/pg_ctl) or Docker. Neither is available.');
    process.exit(1);
  }
  const state = { pids: {}, startedAt: new Date().toISOString(), postgres: native ? 'native' : 'docker' };
  writeState(state);

  log('applying schema (prisma db push)');
  const prisma = join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  must('prisma db push', run(process.execPath, [prisma, 'db', 'push', '--skip-generate', '--accept-data-loss'], env));
  must('prisma generate', run(process.execPath, [prisma, 'generate'], env));

  log('seeding fake accounts for every role');
  const tsx = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  must('seed', run(process.execPath, [tsx, 'prisma/seed-demo.ts'], env));

  state.pids.mailSink = startDetached('mail-sink', process.execPath, ['scripts/lib/preview-mail-sink.cjs'], env);
  writeState(state);
  await waitFor('mail sink', async () => (await fetch('http://127.0.0.1:' + ports.mail + '/__sink/health')).ok, 20000);

  state.pids.authShim = startDetached('auth-shim', process.execPath, ['scripts/lib/preview-auth-shim.cjs'], env);
  writeState(state);
  await waitFor('auth shim', async () => (await fetch('http://127.0.0.1:' + ports.auth + '/auth/v1/health')).ok, 20000);

  state.pids.coursera = startDetached('coursera-stub', process.execPath, ['scripts/lib/preview-coursera-stub.cjs'], env);
  writeState(state);
  await waitFor('Coursera stub', async () => (await fetch('http://127.0.0.1:' + ports.coursera + '/__stub/health')).ok, 20000);

  state.pids.ai = startDetached('ai-stub', process.execPath, ['scripts/lib/preview-ai-stub.cjs'], env);
  writeState(state);
  await waitFor('AI stub', async () => (await fetch('http://127.0.0.1:' + ports.ai + '/__stub/health')).ok, 20000);

  state.pids.web = startDetached('web', process.execPath, [join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-H', 'localhost', '-p', env.PREVIEW_WEB_PORT], env);
  writeState(state);
  const web = 'http://localhost:' + env.PREVIEW_WEB_PORT;
  log('waiting for next dev (first compile can take a minute)');
  await waitFor('next dev', async () => (await fetch(web + '/api/health', { redirect: 'manual' })).status === 200, 240000);

  const secs = Math.round((Date.now() - t0) / 1000);
  const accounts = JSON.parse(readFileSync(join(ROOT, 'scripts/proof-accounts.json'), 'utf8'));
  console.log([
    '',
    '=========================================================',
    ' LOCAL PROOF ENV READY in ' + secs + 's  (fake data only)',
    ' ' + web + '/login',
    ...Object.entries(accounts).map(([role, row]) => '   ' + role.padEnd(10) + row.email + '  /  ' + row.password),
    ' Mail sink, Coursera stub and AI stub are on loopback.',
    ' Stop: npm run proof:env:down',
    '=========================================================',
  ].join('\n'));
}

if (process.argv[1]) {
  const invoked = resolve(process.argv[1]);
  if (realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))) {
    if (process.argv[2] === 'down') await down();
    else await up();
  } else if (basename(invoked) === 'proof-env.mjs') {
    console.error('[proof] cannot verify proof-env.mjs entry point; refusing to silently skip');
    process.exitCode = 1;
  }
}
