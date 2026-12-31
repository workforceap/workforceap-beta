#!/usr/bin/env node
/**
 * Layer 4 checks for the pressure-test bug classes. Draft PR #3086 fixes the
 * current instances. This gate stops new code from putting them back.
 *
 * 1. User-supplied links must use `httpUrl` / `optionalHttpUrl`
 *    (`lib/validation/httpUrl.ts`), which call `isHttpOrHttpsUrl`.
 *    `z.string().url()` accepts `javascript:`, `data:` and `vbscript:`.
 * 2. Model-calling routes must call a role guard, not only `getUser()`.
 *    Member AI self-serve uses `denyUnlessMemberAiSelfServe`.
 * 3. A `findMany` with `take` must not feed a count, total or tile.
 *    Official totals use a SQL `count`.
 * 4. Seat, quota and cap writes must lock (`FOR UPDATE` or
 *    `pg_advisory_xact_lock`) before counting and creating.
 * 5. Cron email sends must claim a sent marker first (`emailedAt` /
 *    `cronSendMarker`).
 * 6. Every `app/(portal)/*` top-level segment must appear in middleware
 *    `PORTAL_PATHS` (or `ADMIN_PATHS` for `/admin`).
 *
 * Existing violations stay on the allowlists below with a TODO pointing at
 * #3086 so this PR does not change production behavior.
 *
 * Usage: node scripts/lint/check-pressure-test-regressions.mjs
 *        node scripts/lint/check-pressure-test-regressions.mjs --inventory
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const INVENTORY = process.argv.includes('--inventory');

export const MESSAGES = {
  url: 'Do not validate a user-supplied link with z.string().url(). Use httpUrl or optionalHttpUrl from lib/validation/httpUrl.ts (isHttpOrHttpsUrl), so javascript:, data: and vbscript: are rejected.',
  ai: 'Model-calling routes must call a role guard, not only a session check. Member AI self-serve uses denyUnlessMemberAiSelfServe from lib/auth/requireMemberAiAccess.ts; staff routes use isAdmin, isCounselor, or getProfileRole.',
  cap: 'A findMany with take must not feed a count, total or tile. Use a SQL count (prisma.<model>.count or $queryRaw) for official totals.',
  quota: 'Do not count seats, quota or a cap and then create/update without a lock. Take SELECT … FOR UPDATE or pg_advisory_xact_lock in the same transaction before the count.',
  cron: 'Cron routes must atomically claim a sent marker before sending email. Claim emailedAt with updateMany({ where: { emailedAt: null } }) or insert a cronSendMarker row first.',
  portal: 'Every app/(portal) top-level segment must be listed in middleware PORTAL_PATHS (or ADMIN_PATHS for /admin) so signed-out visitors hit the login gate.',
};

/** TODO: remove after #3086 lands and the call sites use httpUrl. */
export const URL_ALLOWLIST = new Set([
  'app/api/org/[slug]/settings/route.ts',
  'app/api/member/applications/[id]/route.ts',
  'app/api/employer/hiring-intents/route.ts',
  'app/api/employer/jobs/[id]/route.ts',
  'app/api/employer/jobs/import/route.ts',
  'app/api/employer/jobs/import-bulk/route.ts',
  'app/api/employer/jobs/route.ts',
  'app/api/admin/programs/catalog/route.ts',
  'app/api/admin/settings/organization/route.ts',
  'app/api/admin/partners/[id]/route.ts',
  'app/api/admin/partners/route.ts',
  'app/api/admin/employers/route.ts',
  'app/api/(portal)/dashboard/jobs/[id]/apply/route.ts',
  'lib/validation/jobMatchScorer.ts',
  'lib/employer/employerSettingsSchema.ts',
  'lib/agents/knowledge/manifest.ts',
  'lib/validation/httpUrl.ts',
]);

/** TODO: remove after #3086 adds denyUnlessMemberAiSelfServe / member-role checks. */
export const AI_ALLOWLIST = new Set([
  'app/api/ai/cover-letter/route.ts',
  'app/api/ai/elevator-pitch/route.ts',
  'app/api/ai/export-pdf/route.ts',
  'app/api/ai/extract-resume-skills/route.ts',
  'app/api/ai/extract-resume-text/route.ts',
  'app/api/ai/gap-analyzer/route.ts',
  'app/api/ai/interview/response/route.ts',
  'app/api/ai/interview/results/route.ts',
  'app/api/ai/interview/start/route.ts',
  'app/api/ai/interview-practice/route.ts',
  'app/api/ai/interview-voice/route.ts',
  'app/api/ai/job-match-scorer/route.ts',
  'app/api/ai/job-tailor/[jobId]/route.ts',
  'app/api/ai/linkedin-about/route.ts',
  'app/api/ai/linkedin-headline/route.ts',
  'app/api/ai/resume-rewriter/route.ts',
  'app/api/ai/resume-strength/route.ts',
  'app/api/ai/salary-negotiation/route.ts',
  'app/api/ai/skill-mapper/route.ts',
  'app/api/counselor/feedback/route.ts',
  'app/api/interview/history/route.ts',
  'app/api/member/readiness/summary/route.ts',
  'app/api/member/resume/generate/route.ts',
  'app/api/public/wioa-qualification/voice-session/route.ts',
  'app/api/skill-missions/[courseSlug]/evaluate/route.ts',
  'app/api/skill-missions/[courseSlug]/hint/route.ts',
]);

/** TODO: remove after #3086 switches admin attention headlines to SQL counts. */
export const CAP_ALLOWLIST = new Set([
  'lib/attention/admin.ts',
  'lib/attention/counselor.ts',
  'app/(portal)/counselor/students/page.tsx',
  'app/api/admin/coursera/sync-progress/route.ts',
  'app/api/admin/users/free-deleted-emails/route.ts',
  'app/api/counselor/analytics/route.ts',
  'app/api/counselor/dashboard/route.ts',
  'app/api/cron/partner-outcome-digest/route.ts',
  'app/api/cron/weekly-recap/route.ts',
]);

/** TODO: remove after #3086 locks the partner row before counting sponsored seats. */
export const QUOTA_ALLOWLIST = new Set([
  'app/api/apply/signup/route.ts',
]);

/** TODO: remove after #3086 claims emailedAt / cronSendMarker before send. */
export const CRON_ALLOWLIST = new Set([
  'app/api/cron/weekly-recap/route.ts',
  'app/api/cron/weekly-recap-email/route.ts',
  'app/api/cron/applicant-aging-digest/route.ts',
  'app/api/cron/applicant-followup/route.ts',
  'app/api/cron/course-accountability/route.ts',
  'app/api/cron/employer-pending-applicants/route.ts',
  'app/api/cron/inactive-nudge/route.ts',
  'app/api/cron/inactivity-nudge/route.ts',
  'app/api/cron/interview-reminders/route.ts',
  'app/api/cron/job-alerts/route.ts',
  'app/api/cron/job-expiry/route.ts',
  'app/api/cron/milestone-celebration/route.ts',
  'app/api/cron/onboarding-stalls/route.ts',
  'app/api/cron/partner-outcome-digest/route.ts',
  'app/api/cron/wioa-report/route.ts',
  'lib/cron/at-risk-alerts.ts',
  'lib/cron/onboardingStallNudges.ts',
]);

/**
 * TODO: /leader is fixed by #3086. /coach is still missing from PORTAL_PATHS
 * on this branch; keep it allowlisted until that gate lands.
 */
export const PORTAL_ALLOWLIST = new Set(['/leader', '/coach']);

const ROLE_GUARDS = new Set([
  'denyUnlessMemberAiSelfServe',
  'isAdmin',
  'isAdminInOrg',
  'isSuperAdmin',
  'isCounselor',
  'isEmployer',
  'isPartner',
  'requireAdmin',
  'requireAdminOrCounselor',
  'getProfileRole',
  'getUserRoles',
  'hasActiveVoiceSessionUser',
  'resolveHelpAccess',
  'assertStaffCanAccessMemberRecord',
]);

const MODEL_IMPORTS = [
  '@/lib/ai/groq',
  '@/lib/ai/anthropicChat',
  '@/lib/ai/jobTailor',
  '@/lib/ai/skillMissionEval',
  '@/lib/ai/skillMissionHint',
  '@/lib/ai/outreachDrafter',
  '@/lib/ai/resumeBuildProviders',
  '@/lib/ai/elevenlabs',
  '@/lib/ai/elevenlabsAgents',
];

const MODEL_CALLS = new Set([
  'chatCompletion',
  'claudeChat',
  'tailorResumeForJob',
  'evaluateSkillMission',
  'generateSkillMissionHint',
  'draftCounselorOutreach',
  'generateResumeBuildText',
  'generateSpeech',
  'startElevenLabsPortalSession',
]);

const WRITE_METHODS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert']);
const COUNT_VALUE_NAME = /^(count|total|tile|headline|enrolled|atRisk|activeStudents|rosterCount|totalCount|totalMembers)$/i;
const QUOTA_NAME = /\b(seat|quota|seatCap|sponsorshipSeat|usedSeats|sponsoredSeat)\w*/i;

function walk(dir, out = [], pred = () => true) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.next') continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out, pred);
    else if (pred(path)) out.push(path);
  }
  return out;
}

function relOf(file, root = ROOT) {
  return relative(root, file).split('\\').join('/');
}

function parse(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function lineOf(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function calleeName(node) {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function collectCalls(source) {
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

function hasZodStringUrl(source) {
  const hits = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'url'
    ) {
      const inner = node.expression.expression;
      if (
        ts.isCallExpression(inner) &&
        ts.isPropertyAccessExpression(inner.expression) &&
        inner.expression.name.text === 'string' &&
        ts.isIdentifier(inner.expression.expression) &&
        inner.expression.expression.text === 'z'
      ) {
        hits.push(node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

export function scanUrlSource(rel, text) {
  if (/\.(test|spec)\.(ts|tsx)$/.test(rel)) return [];
  const source = parse(rel, text);
  return hasZodStringUrl(source).map((node) => ({
    rule: 'url',
    file: rel,
    line: lineOf(source, node),
    message: MESSAGES.url,
  }));
}

function fileCallsRoleGuard(source) {
  return collectCalls(source).some((call) => ROLE_GUARDS.has(calleeName(call)));
}

function isAiRoute(rel) {
  return /^app\/api\/ai\/.+\/route\.ts$/.test(rel);
}

function isModelCallingRoute(rel, text) {
  if (!/^app\/api\/.+\/route\.ts$/.test(rel)) return false;
  if (isAiRoute(rel)) return true;
  if (MODEL_IMPORTS.some((mod) => text.includes(mod))) {
    return [...MODEL_CALLS].some((name) => text.includes(name));
  }
  return [...MODEL_CALLS].some((name) => text.includes(`${name}(`));
}

export function scanAiSource(rel, text) {
  if (!isModelCallingRoute(rel, text)) return [];
  const source = parse(rel, text);
  if (fileCallsRoleGuard(source)) return [];
  return [{ rule: 'ai', file: rel, line: 1, message: MESSAGES.ai }];
}

function objectHasTake(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((prop) => {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return false;
    const name = prop.name;
    return (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'take';
  });
}

function findManyWithTake(source) {
  const hits = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'findMany' &&
      node.arguments[0] &&
      objectHasTake(node.arguments[0])
    ) {
      hits.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

function assignedName(node) {
  let current = node.parent;
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
    if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isIdentifier(current.left)) return current.left.text;
    }
    current = current.parent;
  }
  return null;
}

function identifierLengthUses(source, name) {
  const uses = [];
  function visit(node) {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'length' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    ) {
      uses.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return uses;
}

function lengthFeedsOfficialCount(source, lengthNode) {
  let current = lengthNode.parent;
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && COUNT_VALUE_NAME.test(current.name.text)) {
      return true;
    }
    if (ts.isPropertyAssignment(current)) {
      const key = current.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && COUNT_VALUE_NAME.test(key.text)) return true;
    }
    if (ts.isShorthandPropertyAssignment(current) && COUNT_VALUE_NAME.test(current.name.text)) return true;
    if (ts.isFunctionLike(current) || ts.isSourceFile(current)) break;
    current = current.parent;
  }
  return false;
}

function takeUsesCap(call, source) {
  const arg = call.arguments[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  for (const prop of arg.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = prop.name;
    if (!(ts.isIdentifier(name) || ts.isStringLiteral(name)) || name.text !== 'take') continue;
    if (/CAP/.test(prop.initializer.getText(source))) return true;
  }
  return false;
}

export function scanCapSource(rel, text) {
  if (/\.(test|spec)\.(ts|tsx)$/.test(rel)) return [];
  const source = parse(rel, text);
  const findings = [];
  const buildsAttentionTotals = /\bbuildAttentionQueue\s*\(/.test(text);
  for (const call of findManyWithTake(source)) {
    const name = assignedName(call);
    const lengthFeedsCount = Boolean(
      name && identifierLengthUses(source, name).some((node) => lengthFeedsOfficialCount(source, node)),
    );
    const capFeedsAttention = takeUsesCap(call, source) && buildsAttentionTotals;
    if (!lengthFeedsCount && !capFeedsAttention) continue;
    findings.push({
      rule: 'cap',
      file: rel,
      line: lineOf(source, call),
      message: MESSAGES.cap,
    });
  }
  return findings;
}

function functionHasLock(text) {
  return /FOR UPDATE|pg_advisory_xact_lock|pg_advisory_lock/.test(text);
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

export function scanQuotaSource(rel, text) {
  if (/\.(test|spec)\.(ts|tsx)$/.test(rel)) return [];
  const code = stripComments(text);
  if (!QUOTA_NAME.test(code) && !QUOTA_NAME.test(rel)) return [];
  const source = parse(rel, text);
  const findings = [];

  function visitFn(node) {
    if (ts.isFunctionLike(node) || ts.isSourceFile(node)) {
      const bodyText = stripComments(node.getText(source));
      if (QUOTA_NAME.test(bodyText) && !functionHasLock(bodyText)) {
        const calls = [];
        function visit(child) {
          if (ts.isCallExpression(child)) calls.push(child);
          ts.forEachChild(child, visit);
        }
        visit(node);
        const countCall = calls.find((call) => calleeName(call) === 'count');
        const writeCall = calls.find((call) => WRITE_METHODS.has(calleeName(call)));
        if (countCall && writeCall && countCall.getStart(source) < writeCall.getStart(source)) {
          const line = lineOf(source, countCall);
          if (!findings.some((finding) => finding.line === line)) {
            findings.push({
              rule: 'quota',
              file: rel,
              line,
              message: MESSAGES.quota,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visitFn);
  }

  visitFn(source);
  return findings;
}

function isCronFile(rel) {
  return /^app\/api\/cron\/.+/.test(rel) || /^lib\/cron\/.+\.ts$/.test(rel);
}

function sendEmailCalls(source) {
  return collectCalls(source).filter((call) => /^send\w*Email$/.test(calleeName(call) ?? ''));
}

function claimCalls(source) {
  const claims = [];
  for (const call of collectCalls(source)) {
    const name = calleeName(call);
    const text = call.getText(source);
    if (name === 'create' && /cronSendMarker|SendMarker|sentAt:\s*(null|UNSENT)|emailedAt:\s*null/.test(text)) {
      claims.push(call);
    }
    if (name === 'updateMany' && /emailedAt:\s*null|sentAt:\s*null/.test(text)) claims.push(call);
    if (/FOR UPDATE|pg_advisory_xact_lock/.test(text)) claims.push(call);
  }
  return claims;
}

export function scanCronSource(rel, text) {
  if (!isCronFile(rel) || /\.(test|spec)\.(ts|tsx)$/.test(rel)) return [];
  const source = parse(rel, text);
  const sends = sendEmailCalls(source);
  if (sends.length === 0) return [];
  const claims = claimCalls(source);
  const firstSend = Math.min(...sends.map((call) => call.getStart(source)));
  const claimedFirst = claims.some((call) => call.getStart(source) < firstSend);
  if (claimedFirst) return [];
  return [{
    rule: 'cron',
    file: rel,
    line: lineOf(source, sends[0]),
    message: MESSAGES.cron,
  }];
}

export function parsePathList(middlewareText, constName) {
  const match = middlewareText.match(new RegExp(`const ${constName} = \\[([\\s\\S]*?)\\];`));
  if (!match) return [];
  return [...match[1].matchAll(/['"](\/[^'"]+)['"]/g)].map((row) => row[1]);
}

export function listPortalSegments(root = ROOT) {
  const portalRoot = join(root, 'app', '(portal)');
  let entries;
  try {
    entries = readdirSync(portalRoot);
  } catch {
    return [];
  }
  return entries.filter((name) => {
    if (name.startsWith('.') || name.includes('.')) return false;
    try {
      return statSync(join(portalRoot, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

export function scanPortal(root = ROOT) {
  const middlewarePath = join(root, 'middleware.ts');
  const middlewareText = readFileSync(middlewarePath, 'utf8');
  const portalPaths = new Set(parsePathList(middlewareText, 'PORTAL_PATHS'));
  const adminPaths = new Set(parsePathList(middlewareText, 'ADMIN_PATHS'));
  const findings = [];
  for (const segment of listPortalSegments(root)) {
    const path = `/${segment}`;
    if (portalPaths.has(path) || adminPaths.has(path)) continue;
    findings.push({
      rule: 'portal',
      file: 'middleware.ts',
      line: 1,
      segment: path,
      message: `${MESSAGES.portal} Missing ${path}.`,
    });
  }
  return findings;
}

function allowlisted(finding) {
  if (INVENTORY) return false;
  switch (finding.rule) {
    case 'url':
      return URL_ALLOWLIST.has(finding.file);
    case 'ai':
      return AI_ALLOWLIST.has(finding.file);
    case 'cap':
      return CAP_ALLOWLIST.has(finding.file);
    case 'quota':
      return QUOTA_ALLOWLIST.has(finding.file);
    case 'cron':
      return CRON_ALLOWLIST.has(finding.file);
    case 'portal':
      return PORTAL_ALLOWLIST.has(finding.segment);
    default: {
      const exhaustive = finding.rule;
      throw new Error(`unknown rule ${exhaustive}`);
    }
  }
}

export function scanRepo(root = ROOT) {
  const tsFiles = [
    ...walk(join(root, 'app'), [], (path) => /\.(ts|tsx)$/.test(path)),
    ...walk(join(root, 'lib'), [], (path) => /\.(ts|tsx)$/.test(path)),
    ...walk(join(root, 'components'), [], (path) => /\.(ts|tsx)$/.test(path)),
  ];

  const findings = [];
  for (const file of tsFiles) {
    const rel = relOf(file, root);
    const text = readFileSync(file, 'utf8');
    findings.push(...scanUrlSource(rel, text));
    findings.push(...scanAiSource(rel, text));
    findings.push(...scanCapSource(rel, text));
    findings.push(...scanQuotaSource(rel, text));
    findings.push(...scanCronSource(rel, text));
  }
  findings.push(...scanPortal(root));
  return findings;
}

export function summarize(findings) {
  const rules = ['url', 'ai', 'cap', 'quota', 'cron', 'portal'];
  return rules.map((rule) => {
    const rows = findings.filter((finding) => finding.rule === rule);
    const allowed = rows.filter((finding) => {
      const previous = INVENTORY;
      // summarize uses the exported allowlists directly
      void previous;
      switch (rule) {
        case 'url':
          return URL_ALLOWLIST.has(finding.file);
        case 'ai':
          return AI_ALLOWLIST.has(finding.file);
        case 'cap':
          return CAP_ALLOWLIST.has(finding.file);
        case 'quota':
          return QUOTA_ALLOWLIST.has(finding.file);
        case 'cron':
          return CRON_ALLOWLIST.has(finding.file);
        case 'portal':
          return PORTAL_ALLOWLIST.has(finding.segment);
        default:
          return false;
      }
    });
    return {
      rule,
      violations: rows.length,
      allowlisted: allowed.length,
      open: rows.length - allowed.length,
    };
  });
}

const isDirectRun = process.argv[1] && fileURLToPathSafe(process.argv[1]).endsWith('check-pressure-test-regressions.mjs');

function fileURLToPathSafe(value) {
  return value.split('\\').join('/');
}

if (isDirectRun) {
  const findings = scanRepo(ROOT);
  const open = findings.filter((finding) => !allowlisted(finding));
  const summary = summarize(findings);
  for (const row of summary) {
    console.log(
      `check-pressure-test-regressions: ${row.rule} violations=${row.violations} allowlisted=${row.allowlisted} open=${row.open}`,
    );
  }
  if (open.length > 0) {
    for (const finding of open) {
      const where = finding.segment ? `${finding.file} ${finding.segment}` : `${finding.file}:${finding.line}`;
      console.error(`${where}\n  ${finding.message}`);
    }
    console.error(`\ncheck-pressure-test-regressions: ${open.length} finding(s)`);
    process.exit(1);
  }
  console.log('check-pressure-test-regressions: ok');
}
