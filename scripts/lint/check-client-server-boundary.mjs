#!/usr/bin/env node
/**
 * Client modules must not runtime-import the database or server-only modules.
 *
 * A `'use client'` file is bundled for the browser. A value import of
 * `@/lib/db/prisma`, `@prisma/client`, or a module that starts with
 * `import 'server-only'` pulls server code toward the client bundle.
 * `import type` is erased and stays allowed: several client components
 * already import Prisma enums that way.
 *
 * Motivated by the tenant and secret boundary this repo keeps repairing
 * (#2977, #2979, #2983) and by the standing rule that client code cannot
 * reach the database. Type-only Prisma imports are not findings.
 *
 * Usage: node scripts/lint/check-client-server-boundary.mjs
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const SCAN_ROOTS = ['app', 'components', 'lib', 'hooks'];
const EXTENSIONS = new Set(['.ts', '.tsx']);

const SERVER_ONLY_FILES = new Set();

function walk(dir, out = []) {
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
    if (stat.isDirectory()) walk(path, out);
    else if (EXTENSIONS.has(path.slice(path.lastIndexOf('.')))) out.push(path);
  }
  return out;
}

function isServerOnlyModule(file) {
  if (SERVER_ONLY_FILES.has(file)) return true;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const server = /^\s*import\s+['"]server-only['"]/.test(text);
  if (server) SERVER_ONLY_FILES.add(file);
  return server;
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('@/') && !specifier.startsWith('.')) return null;
  const base = specifier.startsWith('@/')
    ? join(ROOT, specifier.slice(2))
    : join(fromFile, '..', specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function isClientModule(text) {
  return /^\s*['"]use client['"]/.test(text);
}

function scanFile(file) {
  const text = readFileSync(file, 'utf8');
  if (!isClientModule(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const typeOnly = Boolean(node.importClause?.isTypeOnly) ||
        Boolean(
          node.importClause?.namedBindings &&
            ts.isNamedImports(node.importClause.namedBindings) &&
            node.importClause.namedBindings.elements.length > 0 &&
            node.importClause.namedBindings.elements.every((el) => el.isTypeOnly) &&
            !node.importClause.name,
        );
      if (!typeOnly) {
        const banned =
          specifier === '@prisma/client' ||
          specifier === 'server-only' ||
          specifier === '@/lib/db/prisma' ||
          specifier.endsWith('/lib/db/prisma');
        const resolved = resolveImport(file, specifier);
        const serverModule = resolved ? isServerOnlyModule(resolved) : false;
        if (banned || serverModule) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          findings.push({
            file: relative(ROOT, file),
            line: line + 1,
            specifier,
            message:
              'A client module cannot runtime-import the database or a server-only module. Keep the query on the server and pass data in, or use `import type` for Prisma types. See docs/SOFTWARE_FACTORY.md (Layer 4).',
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
    console.error(`${finding.file}:${finding.line} imports ${finding.specifier}\n  ${finding.message}`);
  }
  console.error(`\ncheck-client-server-boundary: ${findings.length} finding(s)`);
  process.exit(1);
}

console.log('check-client-server-boundary: ok');
