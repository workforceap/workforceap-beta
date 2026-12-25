import {
  getCourseGradebookReports,
  listPrograms,
  type B4BGradebookReport,
} from '@/lib/coursera/b4bClient';
import {
  countDistinctReadings,
  recordLearningHoursSnapshots,
  snapshotInputsFromGradebook,
} from '@/lib/coursera/learningHoursSnapshot.server';
import { safeErrorText } from '@/lib/coursera/redactEmails';
import { resolveUserIdsByCourseraEmails } from '@/lib/coursera/resolveUserIdByEmail';
import { getDefaultOrganizationId } from '@/lib/tenant/organization';

/**
 * Nightly capture of every member's cumulative Coursera learning hours.
 *
 * Reads `courseGradebookReports` one program at a time, a page at a time,
 * so the call count grows with pages, not learners (B4B rate-limits hard).
 *
 * Members only. Learner emails are used in memory to find the member and are
 * then dropped: a learner who matches no member is counted in
 * `unmatchedLearners` and not written, and no email is stored, logged or
 * returned.
 */

const PAGE_LIMIT = 500;
export const MAX_PAGES_PER_PROGRAM = 20;
export const MAX_PROGRAM_PAGES = 5;

export type LearningHoursNightlyResult = {
  programs: number;
  programErrors: number;
  /** Programs that still had a next page after MAX_PAGES_PER_PROGRAM; the rest of them was not read. */
  programsTruncated: number;
  /** The program list still had a next page after MAX_PROGRAM_PAGES; later programs were not read. */
  programListTruncated: boolean;
  rowsScanned: number;
  snapshotsWritten: number;
  skippedNoHours: number;
  skippedNoIdentity: number;
  /** Distinct learners (by email) who match no member. Counted, never written. */
  unmatchedLearners: number;
  /** Distinct member readings (member and course) this run had to write. If it is above snapshotsWritten, some were not written. */
  readingsToWrite: number;
  stoppedForTime: boolean;
};

export async function captureNightlyLearningHours(opts: {
  /** Stop starting new requests after this many ms; what is read so far is still written. */
  budgetMs: number;
  now?: () => number;
}): Promise<LearningHoursNightlyResult> {
  const now = opts.now ?? Date.now;
  // One start time dates the whole run: the Central day and the captured
  // timestamps are fixed here, before the (slow) Coursera reads, so a run that
  // starts before Central midnight is not re-dated by the time it takes.
  const startedAt = new Date(now());
  const deadline = now() + opts.budgetMs;
  const outOfTime = () => now() >= deadline;

  const programIds: string[] = [];
  let programListTruncated = false;
  let programStart: number | undefined;
  for (let page = 0; page < MAX_PROGRAM_PAGES; page += 1) {
    const envelope = await listPrograms({ excludeContent: true, limit: 100, start: programStart });
    programIds.push(...envelope.elements.map((p) => p.id).filter(Boolean));
    if (envelope.paging.next == null || envelope.elements.length === 0) break;
    programStart = envelope.paging.next;
    if (page === MAX_PROGRAM_PAGES - 1) programListTruncated = true;
  }

  let rows: B4BGradebookReport[] = [];
  let programErrors = 0;
  let programsTruncated = 0;
  let stoppedForTime = false;
  for (const programId of programIds) {
    if (outOfTime()) {
      stoppedForTime = true;
      break;
    }
    try {
      let start: number | undefined;
      let hasMore = false;
      for (let page = 0; page < MAX_PAGES_PER_PROGRAM; page += 1) {
        const envelope = await getCourseGradebookReports({ programId, start, limit: PAGE_LIMIT });
        rows.push(...envelope.elements);
        hasMore = envelope.paging.next != null && envelope.elements.length > 0;
        if (!hasMore) break;
        if (outOfTime()) {
          stoppedForTime = true;
          break;
        }
        start = envelope.paging.next;
      }
      // Out of pages, not out of time: the program has more rows than we read.
      if (hasMore && !stoppedForTime) programsTruncated += 1;
    } catch (err) {
      // One program failing must not lose the others' readings.
      programErrors += 1;
      console.warn(
        `[learningHoursNightly] gradebook fetch failed for program=${programId}:`,
        safeErrorText(err),
      );
    }
    if (stoppedForTime) break;
  }

  const organizationId = await getDefaultOrganizationId();
  const emails = rows
    .map((row) => (row.email ?? (row.externalId?.includes('@') ? row.externalId : ''))?.trim().toLowerCase())
    .filter((email): email is string => Boolean(email));
  const userByEmail = await resolveUserIdsByCourseraEmails(emails, { organizationId });

  const { inputs, skippedNoHours, skippedNoIdentity, unmatchedLearners } = snapshotInputsFromGradebook(
    rows,
    (email) => {
      const userId = userByEmail.get(email);
      return userId ? { organizationId, userId } : null;
    },
    'b4b_gradebook_nightly',
  );
  const rowsScanned = rows.length;
  // The emails have done their job: drop them before the write.
  rows = [];
  userByEmail.clear();
  const readingsToWrite = countDistinctReadings(inputs);
  const snapshotsWritten = await recordLearningHoursSnapshots(inputs, startedAt);

  return {
    programs: programIds.length,
    programErrors,
    programsTruncated,
    programListTruncated,
    rowsScanned,
    snapshotsWritten,
    skippedNoHours,
    skippedNoIdentity,
    unmatchedLearners,
    readingsToWrite,
    stoppedForTime,
  };
}
