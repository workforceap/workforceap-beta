#!/usr/bin/env node
/**
 * Run TLC on the Coursera learning-hours pilot when Java and tla2tools are available.
 * CI does not require TLC. The property test is the required check.
 *
 *   node scripts/run-learning-hours-tlc.mjs
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const specDir = 'docs/formal/coursera-learning-hours';
const jar = process.env.TLA2TOOLS_JAR ?? '/tmp/tla2tools.jar';

if (!existsSync(jar)) {
  console.log(`TLC jar not found at ${jar}. Spec is at ${specDir}/LearningHours.tla. Property test remains the required gate.`);
  process.exit(0);
}

const result = spawnSync(
  'java',
  ['-cp', jar, 'tlc2.TLC', '-config', 'LearningHours.cfg', 'LearningHours.tla'],
  { cwd: specDir, encoding: 'utf8' },
);
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exit(result.status ?? 1);
