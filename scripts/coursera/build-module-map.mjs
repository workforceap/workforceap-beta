#!/usr/bin/env node
/**
 * Build data/coursera/module-map.json: course -> module -> item structure for
 * every Coursera course in lib/content/courseraDiscoveredCatalog.ts.
 *
 * Source: Coursera's public onDemandCourseMaterials.v2 endpoint (anonymous
 * GET, browser-like headers, `showLockedItems=true` so graded items that are
 * locked for an anonymous visitor are still listed). No credentials are used.
 *
 *   node scripts/coursera/build-module-map.mjs            # all courses
 *   node scripts/coursera/build-module-map.mjs --only technical-support-fundamentals
 *   node scripts/coursera/build-module-map.mjs --out /tmp/map.json
 *
 * Exits 0 when at least one course was mapped (failures are listed in the
 * output's `skipped` array); exits 1 when nothing could be mapped.
 *
 * See docs/coursera-module-mapping.md.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const CATALOG = path.join(ROOT, 'lib', 'content', 'courseraDiscoveredCatalog.ts');
const DEFAULT_OUT = path.join(ROOT, 'data', 'coursera', 'module-map.json');

const MIN_INTERVAL_MS = 600; // <= 2 req/s
const MAX_ATTEMPTS = 3;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FIELDS = [
  'moduleIds',
  'onDemandCourseMaterialModules.v1(name,slug,lessonIds,optional)',
  'onDemandCourseMaterialLessons.v1(name,itemIds)',
  'onDemandCourseMaterialItems.v2(name,slug,contentSummary,isLocked,lessonId,moduleId,timeCommitment,isOptional,optional)',
].join(',');

/**
 * Coursera contentSummary.typeName -> [normalized type, required].
 * Required = lectures, readings, graded and practice assessments,
 * programming / peer / staff-graded assignments, graded labs (see
 * E:/Hermes/cache/scratch/dag-wap-module-emails/RULES.md "Design decisions").
 * Anything not listed is mapped to type "other", required=false, and its raw
 * typeName is kept in `courseraType` so a reviewer can promote it.
 */
export const TYPE_RULES = {
  lecture: ['lecture', true],
  supplement: ['reading', true],
  reading: ['reading', true],
  exam: ['quiz', true],
  quiz: ['quiz', true],
  assessOpenSinglePage: ['quiz', true],
  gradedAssignment: ['quiz', true],
  ungradedAssignment: ['practice-quiz', true],
  practiceQuiz: ['practice-quiz', true],
  gradedProgramming: ['programming', true],
  programming: ['programming', true],
  ungradedProgramming: ['programming', true],
  peer: ['peer', true],
  phasedPeer: ['peer', true],
  gradedPeer: ['peer', true],
  closedPeer: ['peer', true],
  splitPeerReviewItem: ['peer', true],
  staffGraded: ['staff-graded', true],
  gradedLti: ['graded-lab', true],
  gradedLab: ['graded-lab', true],
  discussionPrompt: ['discussion', false],
  ungradedWidget: ['widget', false],
  ungradedLti: ['ungraded-lab', false],
  ungradedLab: ['ungraded-lab', false],
  workspaceLauncher: ['ungraded-lab', false],
  notebook: ['ungraded-lab', false],
  coach: ['plugin', false],
  plugin: ['plugin', false],
  gradedWidget: ['plugin', false],
};

// A leading bare word "Optional" also marks an item optional ("Optional Module
// Summary", "Optional refresher: ..."); \b keeps "Optionality ..." required.
const OPTIONAL_TITLE = /^\s*(?:\[optional\]|\(optional\)|optional\b)/i;

// Manual required flags for otherwise unmarked items, keyed by `${courseId}/${itemId}`.
// Add a rationale beside each entry. Explicitly optional modules/items always win.
const REQUIRED_OVERRIDES = new Map();

export function classifyItem(typeName, optional, requiredOverride) {
  const rule = TYPE_RULES[typeName];
  const [type, required] = rule ?? ['other', false];
  return { type, required: !optional && (requiredOverride ?? required) };
}

/** Unique {courseId, slug, name} rows from the catalog source (regex, no TS runtime needed). */
export function readCatalogCourses(source) {
  const re = /courseId:\s*"([^"]+)",\s*slug:\s*"([^"]+)",\s*name:\s*"((?:[^"\\]|\\.)*)"/g;
  const byId = new Map();
  for (const m of source.matchAll(re)) {
    const [, courseId, slug, name] = m;
    if (!byId.has(courseId)) byId.set(courseId, { courseId, slug, name: name.replace(/\\"/g, '"') });
  }
  return [...byId.values()];
}

export function contentVersionOf(modules) {
  const ids = modules.map((m) => [m.moduleKey, m.items.map((i) => i.itemId)]);
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

/** Turn one onDemandCourseMaterials.v2 response into a contract course row (or throw). */
export function buildCourse(catalogRow, body) {
  const element = body?.elements?.[0];
  if (!element) throw new Error('no elements in response');
  const linked = body.linked ?? {};
  const modulesById = new Map((linked['onDemandCourseMaterialModules.v1'] ?? []).map((m) => [m.id, m]));
  const lessonsById = new Map((linked['onDemandCourseMaterialLessons.v1'] ?? []).map((l) => [l.id, l]));
  const itemsById = new Map((linked['onDemandCourseMaterialItems.v2'] ?? []).map((i) => [i.id, i]));

  const modules = [];
  for (const moduleId of element.moduleIds ?? []) {
    const mod = modulesById.get(moduleId);
    if (!mod) throw new Error(`module ${moduleId} missing from linked modules`);
    const moduleOptional = mod.optional === true;
    const items = [];
    for (const lessonId of mod.lessonIds ?? []) {
      const lesson = lessonsById.get(lessonId);
      if (!lesson) throw new Error(`lesson ${lessonId} missing from linked lessons`);
      for (const itemId of lesson.itemIds ?? []) {
        const item = itemsById.get(itemId);
        if (!item) throw new Error(`item ${itemId} missing from linked items`);
        const courseraType = item.contentSummary?.typeName ?? 'unknown';
        const name = String(item.name ?? '').trim();
        const optional = moduleOptional || item.isOptional === true || item.optional === true ||
          item.contentSummary?.definition?.optional === true || OPTIONAL_TITLE.test(name);
        const { type, required } = classifyItem(courseraType, optional, REQUIRED_OVERRIDES.get(`${element.id}/${itemId}`));
        items.push({ itemId, name, type, courseraType, required });
      }
    }
    modules.push({
      moduleKey: moduleId,
      name: String(mod.name ?? '').trim(),
      order: modules.length + 1,
      ...(moduleOptional ? { optional: true } : {}),
      items,
    });
  }
  if (modules.length === 0) throw new Error('course has no modules');

  return {
    courseraCourseId: element.id,
    courseSlug: catalogRow.slug,
    courseraSlug: catalogRow.slug,
    courseName: catalogRow.name,
    contentVersion: contentVersionOf(modules),
    modules,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequestAt = 0;

async function fetchMaterials(slug) {
  const url =
    'https://www.coursera.org/api/onDemandCourseMaterials.v2/?q=slug' +
    `&slug=${encodeURIComponent(slug)}&includes=modules,lessons,items&fields=${FIELDS}&showLockedItems=true`;
  let lastError = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: `https://www.coursera.org/learn/${slug}`,
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return { ok: true, body: await res.json() };
      lastError = `HTTP ${res.status}`;
      // 4xx other than 429 will not get better on retry.
      if (res.status !== 429 && res.status < 500) return { ok: false, error: lastError };
    } catch (err) {
      lastError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    if (attempt < MAX_ATTEMPTS) await sleep(2000 * attempt);
  }
  return { ok: false, error: lastError };
}

function parseArgs(argv) {
  const out = { only: new Set(), outPath: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--only' && argv[i + 1]) out.only.add(argv[++i]);
    else if (argv[i] === '--out' && argv[i + 1]) out.outPath = path.resolve(argv[++i]);
  }
  return out;
}

async function main() {
  const { only, outPath } = parseArgs(process.argv.slice(2));
  let catalog = readCatalogCourses(readFileSync(CATALOG, 'utf8'));
  if (only.size) catalog = catalog.filter((c) => only.has(c.slug) || only.has(c.courseId));
  console.log(`Catalog courses to fetch: ${catalog.length}`);

  const courses = [];
  const skipped = [];
  const typeCounts = {};
  for (const [index, row] of catalog.entries()) {
    const prefix = `[${index + 1}/${catalog.length}] ${row.slug}`;
    const res = await fetchMaterials(row.slug);
    if (!res.ok) {
      skipped.push({ courseId: row.courseId, courseraSlug: row.slug, reason: `fetch failed: ${res.error}` });
      console.log(`${prefix} SKIP ${res.error}`);
      continue;
    }
    let course;
    try {
      course = buildCourse(row, res.body);
    } catch (err) {
      skipped.push({ courseId: row.courseId, courseraSlug: row.slug, reason: `bad response: ${err.message}` });
      console.log(`${prefix} SKIP bad response: ${err.message}`);
      continue;
    }
    if (course.courseraCourseId !== row.courseId) {
      skipped.push({
        courseId: row.courseId,
        courseraSlug: row.slug,
        reason: 'courseId mismatch: Coursera returned a different id for this slug',
        returnedCourseId: course.courseraCourseId,
      });
      console.log(`${prefix} SKIP id mismatch (catalog ${row.courseId}, Coursera ${course.courseraCourseId})`);
      continue;
    }
    for (const m of course.modules) for (const i of m.items) typeCounts[i.courseraType] = (typeCounts[i.courseraType] ?? 0) + 1;
    courses.push(course);
    const itemCount = course.modules.reduce((n, m) => n + m.items.length, 0);
    console.log(`${prefix} OK ${course.modules.length} modules, ${itemCount} items`);
  }

  courses.sort((a, b) => a.courseraSlug.localeCompare(b.courseraSlug));
  const totalModules = courses.reduce((n, c) => n + c.modules.length, 0);
  const totalItems = courses.reduce((n, c) => n + c.modules.reduce((k, m) => k + m.items.length, 0), 0);
  const requiredItems = courses.reduce(
    (n, c) => n + c.modules.reduce((k, m) => k + m.items.filter((i) => i.required).length, 0),
    0,
  );

  const out = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source:
      'Anonymous GET https://www.coursera.org/api/onDemandCourseMaterials.v2/?q=slug&slug=<slug>' +
      '&includes=modules,lessons,items&showLockedItems=true (scripts/coursera/build-module-map.mjs). ' +
      'Structure is what Coursera shows a logged-out visitor with locked items listed; enterprise/program ' +
      'variants of a course can differ. Item ids are the short ids used in xAPI object.id /item/<id>. ' +
      'required flags follow docs/coursera-module-mapping.md and may be edited per item.',
    stats: {
      catalogCourses: catalog.length,
      coursesMapped: courses.length,
      coursesSkipped: skipped.length,
      totalModules,
      totalItems,
      requiredItems,
      courseraTypeCounts: Object.fromEntries(Object.entries(typeCounts).sort(([a], [b]) => a.localeCompare(b))),
    },
    courses,
    skipped,
  };

  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  console.log(
    `Wrote ${path.relative(ROOT, outPath)}: ${courses.length} mapped, ${skipped.length} skipped, ` +
      `${totalModules} modules, ${totalItems} items (${requiredItems} required).`,
  );
  if (courses.length === 0) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
