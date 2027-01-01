/**
 * Isolated PostgreSQL proof for the one-open-alert index and its cleanup.
 * Runs in its own database, created from the disposable shadow database.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const migration = readFileSync('prisma/migrations/20270102000000_at_risk_alerts_one_open_per_user/migration.sql', 'utf8');
const target = new URL(process.env.SHADOW_DATABASE_URL ?? '');
assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname), 'Proof database must be local.');
assert.equal(decodeURIComponent(target.pathname.slice(1)), 'wap_shadow', 'Launch from the repository shadow database.');
const proofDatabase = 'wap_one_open_alert_proof';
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
  sql(`
    CREATE TABLE at_risk_alerts (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, score INTEGER NOT NULL, factors JSONB NOT NULL,
      status TEXT NOT NULL, resolved_at TIMESTAMP(3), created_at TIMESTAMP(3) NOT NULL
    );
    INSERT INTO at_risk_alerts VALUES
      ('a-old', 'a', 75, '[{"name":"first90_trouble_reported","weight":1}]', 'open', NULL, '2026-01-01'),
      ('a-new', 'a', 40, '[{"name":"no_login_7_days","weight":25}]', 'open', NULL, '2026-01-02'),
      ('a-ack', 'a', 60, '[]', 'acknowledged', NULL, '2026-01-03'),
      ('b-1', 'b', 90, '[]', 'open', NULL, '2026-01-01'),
      ('b-2', 'b', 50, '[]', 'open', NULL, '2026-01-01'),
      ('c-1', 'c', 55, '[]', 'open', NULL, '2026-01-01'),
      ('d-old', 'd', 80, '[{"name":"first90_trouble_reported","weight":1}]', 'open', NULL, '2026-01-01'),
      ('d-new', 'd', 75, '[{"name":"first90_trouble_reported","weight":1}]', 'open', NULL, '2026-01-02');
  `);
  sql(migration);
  const rows = JSON.parse(sql(`SELECT json_object_agg(id, json_build_object('status', status, 'score', score, 'factors', factors, 'closed', resolved_at IS NOT NULL)) FROM at_risk_alerts;`));
  assert.equal(Object.keys(rows).length, 8, 'no alert is deleted');
  assert.deepEqual([rows['a-old'].status, rows['a-old'].closed], ['resolved', true]);
  assert.equal(rows['a-new'].status, 'open');
  assert.equal(rows['a-new'].score, 75, 'the member-reported score floor is kept');
  assert.deepEqual(rows['a-new'].factors.map((factor) => factor.name), ['no_login_7_days', 'first90_trouble_reported']);
  assert.equal(rows['a-ack'].status, 'acknowledged', 'acknowledged cases are untouched');
  assert.deepEqual([rows['b-1'].status, rows['b-2'].status], ['resolved', 'open'], 'ties resolve by id');
  assert.deepEqual([rows['c-1'].status, rows['c-1'].score], ['open', 55]);
  assert.deepEqual([rows['d-new'].score, rows['d-new'].factors.length], [80, 1], 'a repeated report is not duplicated');

  const insert = (id, status) => psql(`INSERT INTO at_risk_alerts VALUES ('${id}', 'c', 1, '[]', '${status}', NULL, now());`);
  assert.match(insert('c-2', 'open').stderr, /at_risk_alerts_one_open_per_user_idx/);
  assert.equal(insert('c-3', 'acknowledged').status, 0);
  const before = sql(`SELECT md5(string_agg(id || status || score || factors::text, ',' ORDER BY id)) FROM at_risk_alerts;`);
  sql(migration); // a second run changes nothing
  assert.equal(sql(`SELECT md5(string_agg(id || status || score || factors::text, ',' ORDER BY id)) FROM at_risk_alerts;`), before);
  sql(`DROP INDEX "at_risk_alerts_one_open_per_user_idx";`); // the documented rollback
  assert.equal(insert('c-4', 'open').status, 0);
  console.log('one open at-risk alert migration proof passed');
} finally {
  sql(`DROP DATABASE IF EXISTS ${proofDatabase};`, 'wap_shadow');
}
