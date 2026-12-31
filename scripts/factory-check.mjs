#!/usr/bin/env node
/**
 * Lightweight factory check. Confirms the proof skill, flow map, and
 * control-app driver are present. Does not boot the app or record a video.
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const required = [
  '.cursor/skills/verify/SKILL.md',
  '.claude/skills/verify/SKILL.md',
  '.cursor/skills/verify/references/features/README.md',
  '.cursor/skills/verify/references/features/signup-sponsorship.md',
  '.cursor/skills/verify/references/features/at-risk-cron.md',
  '.cursor/skills/verify/references/features/weekly-recap.md',
  '.cursor/skills/verify/references/features/employer-jobs.md',
  '.cursor/skills/verify/references/features/member-ai-tools.md',
  '.claude/skills/verify/references/features/signup-sponsorship.md',
  'scripts/control-app.mjs',
  'scripts/control-app-flows.json',
  'docs/SOFTWARE_FACTORY.md',
  'docs/AGENT-LANES.md',
  'docs/agent-zones.json',
  'docs/SIGNALS.md',
  'docs/formal/coursera-learning-hours/LearningHours.tla',
  'brain/index.md',
  '.cursor/signals/map.json',
  'scripts/signals-brief.mjs',
];

const missing = required.filter((file) => !existsSync(file));
if (missing.length) {
  console.error(`factory-check missing:\n${missing.map((file) => `  ${file}`).join('\n')}`);
  process.exit(1);
}

const flows = JSON.parse(readFileSync('scripts/control-app-flows.json', 'utf8'));
if (!Array.isArray(flows.flows) || flows.flows.length < 8) {
  console.error('factory-check: flow map is too small');
  process.exit(1);
}

const help = spawnSync(process.execPath, ['scripts/control-app.mjs', '--help'], { encoding: 'utf8' });
if (help.status !== 0 || !help.stdout.includes('doctor')) {
  console.error(help.stderr || help.stdout);
  process.exit(1);
}

console.log(`factory-check: ok (${flows.flows.length} flows)`);
