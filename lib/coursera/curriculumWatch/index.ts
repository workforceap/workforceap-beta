import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import type { CurriculumMappingRow } from '@/lib/coursera/curriculumMapping';

// Normalized exports, not raw provider payloads. Never journal unrestricted fields.
const id = z.string().regex(/^[\w.:-]{1,180}$/);
const courseId = z.string().regex(/^(?:Course~)?[\w-]{1,180}$/i).transform(normalizeCourseraCourseId);
const count = z.number().int().nonnegative().safe();
const course = z.object({
  id: courseId,
  name: z.string().trim().min(1).max(240),
  revision: id,
  available: z.boolean(),
  modules: z.array(z.object({ id, revision: id }).strict())
    .refine((items) => new Set(items.map((m) => m.id)).size === items.length, 'Duplicate module'),
}).strict();
const pin = z.object({
  courseraCourseId: courseId,
  canonicalProgramSlug: id,
  canonicalCourseSlug: id,
  curriculumVersion: id,
  moduleId: id.nullable(),
  competencyIds: z.array(id),
  lessonIds: z.array(id),
}).strict();
const pageSchema = z.object({
  scope: z.object({ organizationId: id, courseraOrgId: id }).strict(),
  snapshotId: id,
  mode: z.enum(['full', 'incremental']),
  modifiedSinceTimestamp: count.nullable(),
  throughTimestamp: count,
  start: count,
  next: count.nullable(),
  total: count,
  records: z.array(z.union([course, z.object({ id: courseId, removed: z.literal(true) }).strict()])),
  pins: z.array(pin).default([]),
}).strict();

type Course = z.infer<typeof course>;
type Pin = Omit<CurriculumMappingRow, 'courseraCourseSlug'> & z.infer<typeof pin>;
type Page = z.infer<typeof pageSchema>;
type Review = {
  snapshotId: string;
  throughTimestamp: number;
  courseId: string;
  kind: 'added' | 'modified' | 'removed';
  before: Course | null;
  after: Course | null;
  affected: Pin[];
};

// An exclusive, atomic link publishes a complete page or fails if another writer won.
// Unlinked temp files left by an abrupt exit are not journal entries.
function appendPage(directory: string, sequence: number, json: string) {
  const temp = join(directory, randomUUID() + '.tmp');
  writeFileSync(temp, json, { flag: 'wx', mode: 0o600, flush: true });
  try {
    linkSync(temp, join(directory, sequence + '.json'));
  } finally {
    unlinkSync(temp);
  }
}

/** Replay the small pilot journal, then validate and checkpoint new pages in order. */
export function curriculumWatch(input: unknown, directory?: string) {
  if (!Array.isArray(input)) throw new Error('Expected an array of catalog pages');
  const catalog = new Map<string, Course | null>();
  const pins = new Map<string, Pin>();
  const courseByProvider = new Map<string, string>();
  const providerByCourse = new Map<string, string>();
  const reviews: Review[] = [];
  const seen = new Set<string>();
  const completed = new Set<string>();
  let committedPins: Pin[] = [];
  const staged = new Map<string, Course | null>();
  let scope: Page['scope'] | null = null;
  let watermark: number | null = null;
  let pending: Omit<Page, 'start' | 'next' | 'records' | 'pins'> | null = null;

  const saved = directory ? journalLength(directory) : 0;
  for (let i = 0; i < saved + input.length; i++) {
    const replay = i < saved;
    const raw = replay ? JSON.parse(readFileSync(join(directory!, i + '.json'), 'utf8')) : input[i - saved];
    const parsed = pageSchema.safeParse(raw);
    if (!parsed.success) throw new Error('Invalid catalog metadata at ' + parsed.error.issues[0].path.join('.'));
    const page = parsed.data;
    const json = JSON.stringify(page);
    if (seen.has(json)) {
      if (replay) throw new Error('Duplicate journal entry');
      continue;
    }
    const { start, next, records, pins: additions, ...header } = page;
    scope ??= header.scope;
    if (!isDeepStrictEqual(scope, header.scope)) throw new Error('Catalog scope mismatch');
    if (pending && !isDeepStrictEqual(pending, header)) throw new Error('Finish the pending snapshot first');
    if (completed.has(header.snapshotId) || (watermark !== null && header.throughTimestamp <= watermark)) {
      throw new Error('Stale or conflicting snapshot');
    }
    if (header.mode === 'incremental') {
      if (watermark === null || header.modifiedSinceTimestamp !== watermark) {
        throw new Error('Incremental window must begin at the last complete watermark');
      }
    } else if (header.modifiedSinceTimestamp !== null) {
      throw new Error('Full snapshots must be unfiltered');
    }

    const end = start + records.length;
    if (start !== staged.size || end > header.total || (!records.length && header.total !== 0)
        || next !== (end === header.total ? null : end)) {
      throw new Error('Incomplete, overlapping or out-of-order page');
    }
    if (start !== 0 && additions.length) throw new Error('Supply pins only on the first page');
    for (const binding of additions) {
      // Course identity is fixed at the program/version level, above optional module pins.
      const { canonicalProgramSlug, curriculumVersion, canonicalCourseSlug, courseraCourseId } = binding;
      const providerKey = JSON.stringify([courseraCourseId, canonicalProgramSlug, curriculumVersion]);
      const courseKey = JSON.stringify([canonicalCourseSlug, canonicalProgramSlug, curriculumVersion]);
      if ((courseByProvider.has(providerKey) && courseByProvider.get(providerKey) !== canonicalCourseSlug)
          || (providerByCourse.has(courseKey) && providerByCourse.get(courseKey) !== courseraCourseId)) {
        throw new Error('Cannot rewrite a pinned course identity');
      }
      courseByProvider.set(providerKey, canonicalCourseSlug);
      providerByCourse.set(courseKey, courseraCourseId);
      const key = JSON.stringify([courseKey, binding.moduleId]);
      const existing = pins.get(key);
      if (existing && !isDeepStrictEqual(existing, binding)) throw new Error('Cannot rewrite a pinned mapping');
      pins.set(key, binding);
    }
    for (const row of records) {
      if (staged.has(row.id)) throw new Error('Duplicate course in snapshot');
      if ('removed' in row && header.mode === 'full') throw new Error('Tombstones require an incremental window');
      staged.set(row.id, 'removed' in row ? null : row);
    }

    if (directory && !replay) appendPage(directory, seen.size, json);
    seen.add(json);
    pending = header;
    if (next !== null) continue;

    // Absence means removal only in a complete, unfiltered snapshot.
    if (header.mode === 'full') {
      for (const key of catalog.keys()) if (!staged.has(key)) staged.set(key, null);
    }
    committedPins = [...pins.values()];
    for (const [key, after] of staged) {
      const before = catalog.get(key);
      if (isDeepStrictEqual(before, after)) continue;
      reviews.push({
        snapshotId: header.snapshotId,
        throughTimestamp: header.throughTimestamp,
        courseId: key,
        kind: !after ? 'removed' : before ? 'modified' : 'added',
        before: before ?? null,
        after,
        affected: committedPins.filter((p) => p.courseraCourseId === key),
      });
      catalog.set(key, after);
    }
    completed.add(header.snapshotId);
    watermark = header.throughTimestamp;
    staged.clear();
    pending = null;
  }

  // Re-evaluate every committed pin, even when a new binding arrived with no course changes.
  const unresolvedPins = committedPins.flatMap((binding) => {
    const current = catalog.get(binding.courseraCourseId);
    const reasons: string[] = [];
    if (current === undefined) reasons.push('course-missing');
    else if (current === null) reasons.push('course-removed');
    else {
      if (!current.available) reasons.push('course-unavailable');
      if (binding.moduleId !== null && !current.modules.some((m) => m.id === binding.moduleId)) {
        reasons.push('module-missing');
      }
    }
    return reasons.length ? [{ pin: binding, reasons }] : [];
  });
  return {
    scope,
    watermark,
    resume: pending ? { ...pending, start: staged.size } : null,
    pins: committedPins,
    unresolvedPins,
    reviews,
  };
}

function journalLength(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const files = readdirSync(directory).filter((name) => !name.endsWith('.tmp'));
  if (files.some((name) => !/^(0|[1-9]\d*)\.json$/.test(name))) throw new Error('Expected a dedicated journal directory');
  return files.length;
}
