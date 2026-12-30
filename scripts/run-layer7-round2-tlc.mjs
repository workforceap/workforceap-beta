#!/usr/bin/env node
/**
 * Run TLC on the Layer 7 round-2 models when Java and tla2tools are available.
 * CI does not require TLC. The property tests are the required check.
 *
 *   node scripts/run-layer7-round2-tlc.mjs
 *
 * Current-code models are expected to violate their invariant. Fixed models
 * from draft PR #3086 are expected to hold.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const jar = process.env.TLA2TOOLS_JAR ?? '/tmp/tla2tools.jar';

const specs = [
  {
    dir: 'docs/formal/sponsored-seat-cap',
    module: 'SeatCapCheckThenAct',
    expect: 'violation',
  },
  {
    dir: 'docs/formal/sponsored-seat-cap',
    module: 'SeatCapLocked',
    expect: 'holds',
  },
  {
    dir: 'docs/formal/at-risk-alerts',
    module: 'AtRiskCheckThenAct',
    expect: 'violation',
  },
  {
    dir: 'docs/formal/at-risk-alerts',
    module: 'AtRiskUniqueIndex',
    expect: 'holds',
  },
  {
    dir: 'docs/formal/weekly-recap',
    module: 'WeeklyRecapSendThenMark',
    expect: 'violation',
  },
  {
    dir: 'docs/formal/weekly-recap',
    module: 'WeeklyRecapClaimThenSend',
    expect: 'holds',
  },
  {
    dir: 'docs/formal/nightly-hours-snapshot',
    module: 'HoursBatchAllOrNothing',
    expect: 'violation',
  },
  {
    dir: 'docs/formal/nightly-hours-snapshot',
    module: 'HoursSkipBadRow',
    expect: 'holds',
  },
];

if (!existsSync(jar)) {
  console.log(`TLC jar not found at ${jar}. Specs are under docs/formal/. Property tests remain the required gate.`);
  process.exit(0);
}

let failed = false;

for (const spec of specs) {
  const result = spawnSync(
    'java',
    ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-metadir', `/tmp/tlc-layer7-round2/${spec.module}`, '-config', `${spec.module}.cfg`, `${spec.module}.tla`],
    { cwd: spec.dir, encoding: 'utf8' },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const states = output.match(/(\d+) distinct states found/);
  const violated = /Invariant .+ is violated/.test(output);
  const finished = /Model checking completed/.test(output);
  const distinct = states ? states[1] : 'unknown';

  if (spec.expect === 'violation') {
    if (!violated) {
      console.error(`${spec.module}: expected an invariant violation, TLC did not report one`);
      console.error(output);
      failed = true;
    } else {
      console.log(`${spec.module}: counterexample (${distinct} distinct states)`);
    }
  } else if (!finished || violated || result.status !== 0) {
    console.error(`${spec.module}: expected the invariant to hold`);
    console.error(output);
    failed = true;
  } else {
    console.log(`${spec.module}: holds (${distinct} distinct states)`);
  }
}

process.exit(failed ? 1 : 0);
