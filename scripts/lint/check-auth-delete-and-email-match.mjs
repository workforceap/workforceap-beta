#!/usr/bin/env node
/**
 * Two repeated agent mistakes, blocked at lint time.
 *
 * 1. Direct `auth.admin.deleteUser`.
 *    Rollback paths deleted a login that another request had already claimed:
 *    #2898, #2926, #2945, #2966, #2973, #2982, #2988, #3046.
 *    New code must call `deleteOrphanAuthUserAfterFailedProvision` from
 *    `lib/admin/deleteOrphanAuthUser.ts`, which refuses to delete an Auth id
 *    that a User row still claims. Existing claim-checked call sites stay on
 *    the allowlist below so this gate does not change production behavior.
 *
 * 2. Identity match with `email: { contains }` / `startsWith` / `endsWith`.
 *    Prisma `contains` compiles to ILIKE. A neighbor address then inherits
 *    another learner's Coursera progress or auth match:
 *    #2267, #2320, #2729.
 *    Identity lookup uses exact equality (`equals` + `mode: 'insensitive'`)
 *    or `resolveUserIdByCourseraEmail`. Directory search may still use
 *    `contains`; those files are allowlisted.
 *
 * Usage: node scripts/lint/check-auth-delete-and-email-match.mjs
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const SCAN_ROOTS = ['app', 'components', 'lib'];

/** Files that already claim-check before deleting Auth, or that own the helper. */
export const DELETE_USER_ALLOWLIST = new Set([
  'lib/gdpr/deleteAuthUser.ts',
  'lib/admin/deleteOrphanAuthUser.ts',
  'lib/admin/authUserLifecycle.ts',
  'app/api/partner/signup/route.ts',
  'app/api/admin/members/create/route.ts',
  'app/api/member/delete-account/route.ts',
  'app/api/employer/signup/_signupCleanup.ts',
  'app/api/counselor/sessions/walk-in/route.ts',
]);

/** Directory search, not identity resolution. */
export const EMAIL_CONTAINS_ALLOWLIST = new Set([
  'lib/admin/directorySearch.ts',
  'app/admin/audit-logs/page.tsx',
  'app/api/employer/applications/route.ts',
  'app/api/admin/members/route.ts',
  'app/api/admin/messages/threads/route.ts',
  'app/api/admin/partners/export/route.ts',
  'app/api/admin/employers/export/route.ts',
  'app/api/admin/search/route.ts',
]);

// `contains` is the ILIKE identity bug. `startsWith` / `endsWith` are used for
// fixture-domain exclusion and retired-address sentinels, which are not identity matches.
const FUZZY = new Set(['contains']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(path) && !/\.(test|spec)\.(ts|tsx)$/.test(path)) out.push(path);
  }
  return out;
}

function propertyName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  return null;
}

function scanFile(file) {
  const rel = relative(ROOT, file).split('\\').join('/');
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings = [];

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'deleteUser' &&
      !DELETE_USER_ALLOWLIST.has(rel)
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      findings.push({
        file: rel,
        line: line + 1,
        message:
          'Do not call auth.admin.deleteUser directly. Use deleteOrphanAuthUserAfterFailedProvision from lib/admin/deleteOrphanAuthUser.ts so a claimed login is never deleted (#2898, #2926, #2945, #2966, #2973, #3046).',
      });
    }

    if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'email' && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = propertyName(prop.name);
        if (key && FUZZY.has(key) && !EMAIL_CONTAINS_ALLOWLIST.has(rel)) {
          const { line } = source.getLineAndCharacterOfPosition(prop.getStart(source));
          findings.push({
            file: rel,
            line: line + 1,
            message:
              'Do not match an identity with email contains. Prisma compiles that to ILIKE, so a neighbor address can match the wrong person (#2267, #2320, #2729). Use equals with mode insensitive, or resolveUserIdByCourseraEmail.',
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
  return findings;
}

const findings = SCAN_ROOTS.flatMap((root) => walk(join(ROOT, root))).flatMap(scanFile);

if (findings.length > 0) {
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}\n  ${finding.message}`);
  }
  console.error(`\ncheck-auth-delete-and-email-match: ${findings.length} finding(s)`);
  process.exit(1);
}

console.log('check-auth-delete-and-email-match: ok');
