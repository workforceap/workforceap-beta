/**
 * Isolated PostgreSQL proof for the cron send marker table.
 * Runs in its own database, created from the disposable shadow database.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const migration = readFileSync('prisma/migrations/20261230160000_cron_send_markers/migration.sql', 'utf8');
const target = new URL(process.env.SHADOW_DATABASE_URL ?? '');
assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname), 'Proof database must be local.');
assert.equal(decodeURIComponent(target.pathname.slice(1)), 'wap_shadow', 'Launch from the repository shadow database.');
const proofDatabase = 'wap_cron_send_markers_proof';
const env = {
  ...process.env,
  PGHOST: target.hostname,
  PGPORT: target.port || '5432',
  PGUSER: decodeURIComponent(target.username),
  PGPASSWORD: decodeURIComponent(target.password),
  PGCONNECT_TIMEOUT: '5',
};
function psql(input, database = proofDatabase) {
  return spawnSync('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', database], { env, input, encoding: 'utf8', timeout: 20_000 });
}
function sql(input, database) {
  const result = psql(input, database);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

sql(`DROP DATABASE IF EXISTS ${proofDatabase};`, 'wap_shadow');
sql(`CREATE DATABASE ${proofDatabase};`, 'wap_shadow');
try {
  sql(migration);
  const claim = `INSERT INTO cron_send_markers (job_name, period_key) VALUES ('admin_weekly_recap', '2026-01-02');`;
  sql(claim);
  assert.match(psql(claim).stderr, /cron_send_markers_pkey/, 'a second claim for the same period is rejected');
  sql(`INSERT INTO cron_send_markers (job_name, period_key) VALUES ('admin_weekly_recap', '2026-01-09');`);
  assert.equal(sql(`SELECT relrowsecurity FROM pg_class WHERE relname = 'cron_send_markers';`), 't');
  assert.equal(sql(`SELECT count(*) FROM pg_policies WHERE tablename = 'cron_send_markers';`), '0');
  sql(migration); // a second run changes nothing
  assert.equal(sql(`SELECT count(*) FROM cron_send_markers;`), '2');
  console.log('cron send marker migration proof passed');
} finally {
  sql(`DROP DATABASE IF EXISTS ${proofDatabase};`, 'wap_shadow');
}
