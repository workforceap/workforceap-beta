import { Prisma } from '@prisma/client';

import type { B4BGradebookReport } from '@/lib/coursera/b4bClient';
import { centralDateKey, pickGradebookLearningHours } from '@/lib/coursera/learningHoursDaily';
import { safeErrorText } from '@/lib/coursera/redactEmails';
import { prisma } from '@/lib/db/prisma';

/**
 * Writes cumulative Coursera learning-hours readings into
 * `coursera_learning_hours_snapshots`, one row per member, course and
 * Central-time day. See `lib/coursera/learningHoursDaily.ts` for how daily
 * minutes are read back out.
 *
 * Members only. A Coursera email is used in memory to find the member and is
 * never stored, returned or logged; a learner who matches no member is
 * counted, not written.
 *
 * Only gradebook rows carry hours. Enrollment reports do not, and the raw
 * `coursera_course_progress.learning_hours` stays 0 on the B4B path, so it is
 * not a source here.
 */

export type LearningHoursSnapshotInput = {
  organizationId: string;
  userId: string;
  courseraCourseId: string;
  learningHours: number;
  source: 'b4b_gradebook_nightly' | 'b4b_gradebook_user_sync';
};

/**
 * Rows that can be snapshotted from a gradebook page. `resolve` maps a
 * lowercased Coursera email to its member (or null). Rows without hours are
 * skipped; learners with no member are counted once each in
 * `unmatchedLearners`. No email leaves this function.
 */
export function snapshotInputsFromGradebook(
  rows: B4BGradebookReport[],
  resolve: (email: string) => { organizationId: string; userId: string } | null,
  source: LearningHoursSnapshotInput['source'],
): {
  inputs: LearningHoursSnapshotInput[];
  skippedNoHours: number;
  skippedNoIdentity: number;
  unmatchedLearners: number;
} {
  const inputs: LearningHoursSnapshotInput[] = [];
  const unmatched = new Set<string>();
  let skippedNoHours = 0;
  let skippedNoIdentity = 0;
  for (const row of rows) {
    // Our invitations set externalId to the learner's WAP email, so it is a
    // usable identity when Coursera leaves `email` off the row.
    const externalIdEmail = row.externalId?.includes('@') ? row.externalId : undefined;
    const email = (row.email ?? externalIdEmail)?.trim().toLowerCase() ?? '';
    const courseId = row.courseId?.trim() ?? '';
    if (!email || !courseId) {
      skippedNoIdentity += 1;
      continue;
    }
    const owner = resolve(email);
    if (!owner) {
      unmatched.add(email);
      continue;
    }
    const hours = pickGradebookLearningHours(row);
    if (hours === null) {
      skippedNoHours += 1;
      continue;
    }
    inputs.push({
      organizationId: owner.organizationId,
      userId: owner.userId,
      courseraCourseId: courseId,
      learningHours: hours,
      source,
    });
  }
  return { inputs, skippedNoHours, skippedNoIdentity, unmatchedLearners: unmatched.size };
}

/** How many rows `recordLearningHoursSnapshots` would try to write for these inputs. */
export function countDistinctReadings(inputs: LearningHoursSnapshotInput[]): number {
  return new Set(inputs.map((row) => `${row.organizationId}|${row.userId}|${row.courseraCourseId}`)).size;
}

/**
 * Record one member's readings from the gradebook rows fetched for their email.
 * Never throws: a failed snapshot must not fail the caller's sync. The email is
 * used in memory only and the warning is redacted.
 */
export async function recordMemberLearningHours(args: {
  gradebookReports: B4BGradebookReport[];
  /** The learner's Coursera email; the gradebook query was scoped to it. */
  email: string;
  organizationId: string;
  userId: string;
}): Promise<number> {
  try {
    const { inputs } = snapshotInputsFromGradebook(
      args.gradebookReports.map((row) => ({ ...row, email: args.email })),
      (rowEmail) =>
        rowEmail === args.email.trim().toLowerCase()
          ? { organizationId: args.organizationId, userId: args.userId }
          : null,
      'b4b_gradebook_user_sync',
    );
    return await recordLearningHoursSnapshots(inputs);
  } catch (err) {
    console.warn(
      `[syncUserFromB4B] learning-hours snapshot failed for user=${args.userId}:`,
      safeErrorText(err),
    );
    return 0;
  }
}

/**
 * Upsert today's reading for each input. A second reading on the same Central
 * day, including one from a second Coursera email of the same member, keeps
 * the larger total. A row is only written when the user exists, is not
 * soft-deleted and belongs to the input's organization. Returns the number of
 * rows written.
 */
export async function recordLearningHoursSnapshots(
  inputs: LearningHoursSnapshotInput[],
  capturedAt: Date = new Date(),
): Promise<number> {
  // One row per key per statement: Postgres refuses an ON CONFLICT upsert
  // that touches the same row twice. Keep the larger total, like the table.
  const byKey = new Map<string, LearningHoursSnapshotInput>();
  for (const row of inputs) {
    const key = `${row.organizationId}|${row.userId}|${row.courseraCourseId}`;
    const prev = byKey.get(key);
    if (!prev || row.learningHours > prev.learningHours) byKey.set(key, row);
  }
  const rows = [...byKey.values()].filter((row) => {
    if (!Number.isFinite(row.learningHours) || row.learningHours < 0) {
      console.warn('[coursera-hours] skipping invalid learning hours', {
        userId: row.userId,
        courseraCourseId: row.courseraCourseId,
        hours: row.learningHours,
      });
      return false;
    }
    if (row.learningHours > 999_999.99) {
      console.warn('[coursera-hours] skipping out-of-range learning hours', {
        userId: row.userId,
        courseraCourseId: row.courseraCourseId,
        hours: row.learningHours,
      });
      return false;
    }
    return true;
  });
  if (rows.length === 0) return 0;
  const snapshotDate = centralDateKey(capturedAt);
  let written = 0;
  // Small batches keep each statement well under parameter limits.
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const values = batch.map(
      (row) => Prisma.sql`(
        gen_random_uuid()::text,
        ${row.organizationId}::text,
        ${row.userId}::text,
        ${row.courseraCourseId}::text,
        ${snapshotDate}::date,
        ${row.learningHours.toFixed(2)}::numeric(8,2),
        ${row.source}::text,
        ${capturedAt}::timestamptz,
        ${capturedAt}::timestamptz
      )`,
    );
    // The join to users is the same-organization guard: the foreign key only
    // proves the user exists, and a composite key would mean changing users.
    // FOR SHARE makes this wait for an erase in progress and then see it, so no
    // reading is written for a member who has just been erased.
    written += await prisma.$executeRaw(Prisma.sql`
      INSERT INTO coursera_learning_hours_snapshots (
        id, organization_id, user_id, coursera_course_id,
        snapshot_date, learning_hours, source, first_captured_at, last_captured_at
      )
      SELECT v.id, v.organization_id, v.user_id, v.coursera_course_id,
        v.snapshot_date, v.learning_hours, v.source, v.first_captured_at, v.last_captured_at
      FROM (VALUES ${Prisma.join(values)}) AS v(
        id, organization_id, user_id, coursera_course_id,
        snapshot_date, learning_hours, source, first_captured_at, last_captured_at
      )
      JOIN users u
        ON u.id = v.user_id
       AND u.organization_id = v.organization_id
       AND u.deleted_at IS NULL
      FOR SHARE OF u
      ON CONFLICT (user_id, coursera_course_id, snapshot_date)
      DO UPDATE SET
        learning_hours = GREATEST(coursera_learning_hours_snapshots.learning_hours, EXCLUDED.learning_hours),
        source = EXCLUDED.source,
        last_captured_at = EXCLUDED.last_captured_at
    `);
  }
  return written;
}
