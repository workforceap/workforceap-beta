// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { COURSERA_UMBRELLA_PROGRAM_ID } from '@/lib/content/coursera/learningPaths';
import { assessIntegrationHealth, type HealthInput } from '@/lib/coursera/integrationHealth';

const programSlug = 'cybersecurity-professional-certificate-google';
const courseId = 'N0l8fiV4Ee6DuxLo8f8SVQ'; // Shared with Network+.
const activity = new Date('2026-12-02T12:00:00Z');
const imported = new Date('2026-12-18T12:00:00Z');

function example(): HealthInput {
  return {
    user: {
      id: 'local-1', email: 'learner@example.org', fullName: null,
      enrolledProgram: null, courseraEnrollmentApproved: true,
      courseEnrollments: [{ isPrimary: true, programSlug, curriculumVersion: 'legacy-v1' }],
      courseProgress: [{
        programSlug, courseId, courseSlug: 'old-slug', status: 'COMPLETED',
        completedAt: activity, startedAt: null, lastActivityAt: null,
      }],
      courseraCourseProgress: [{
        programSlug, courseraCourseId: 'Course~' + courseId, collectionId: '81uci', isCompleted: true,
        completionTime: activity, lastActivityTime: null, lastSyncedAt: imported, contractActive: true,
        isRemovedFromProgram: false,
      }],
    },
    membership: { membershipState: 'MEMBER', membershipProgramIds: [COURSERA_UMBRELLA_PROGRAM_ID] },
    identityConflict: false, coverage: 'complete', evidenceTruncated: false,
  };
}

describe('integration health: a roster identity is not proof of enrollment', () => {
  it('requires an actual assignment even for a matching email and twelve imported completions', () => {
    const input = example();
    const user = input.user;
    user.courseEnrollments = [];
    user.courseraEnrollmentApproved = false;
    const first = user.courseraCourseProgress[0]!;
    for (let i = 1; i < 12; i++) {
      user.courseraCourseProgress.push({ ...first, courseraCourseId: 'Course~example-' + i });
    }
    for (const state of [input, { ...input, coverage: 'failed' as const, membership: null }]) {
      expect(assessIntegrationHealth(state)).toMatchObject({
        status: 'missing-assignment', assignment: 'missing', program: null, completed: 12,
        approved: false, lastActivityAt: activity.toISOString(), lastSyncedAt: imported.toISOString(),
      });
    }
  });

  it('matches by normalized ID, counts local plus imported once, and excludes program rollups', () => {
    const input = example();
    const courses = input.user.courseraCourseProgress;
    for (const id of ['Specialization~gCtwKvPFS36rcCrzxSt-Yg', COURSERA_UMBRELLA_PROGRAM_ID + '~81uci',
      'Course~' + COURSERA_UMBRELLA_PROGRAM_ID]) {
      courses.push({ ...courses[0]!, courseraCourseId: id });
    }
    expect(assessIntegrationHealth(input)).toMatchObject({
      status: 'synced', completed: 1, membership: 'confirmed', assignment: 'assigned',
    });
  });

  it('keeps a positive Business roster match separate from the missing portal assignment', () => {
    const input = example();
    input.user.courseEnrollments = [];
    input.user.courseraCourseProgress = [];
    input.user.courseProgress = [];
    input.user.courseraEnrollmentApproved = false;
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'missing-assignment', membership: 'confirmed' });
  });

  it('rejects a known local course slug bound to another course ID even if the import agrees with the ID', () => {
    const input = example();
    const local = input.user.courseProgress[0]!;
    local.courseSlug = 'packt-networking-fundamentals-3mbff';
    expect(assessIntegrationHealth(input).status).toBe('course-mismatch');
    local.courseId = 'Course~' + courseId;
    expect(assessIntegrationHealth(input).status).toBe('course-mismatch');
    local.courseSlug = 'introduction-to-networking-nvidia';
    expect(assessIntegrationHealth(input).status).toBe('synced');
    local.courseSlug = 'legacy-unrecognized-slug';
    expect(assessIntegrationHealth(input).status).toBe('synced');
  });

  it('does not hide a second conflicting binding when the rest of the evidence is consistent', () => {
    const input = example();
    const local = input.user.courseProgress;
    local.push({
      ...local[0]!, courseSlug: ' packt-networking-fundamentals-3mbff ',
      status: 'NOT_STARTED', completedAt: null,
    });
    expect(assessIntegrationHealth(input).status).toBe('course-mismatch');
    local[1]!.courseId = 'Specialization~gCtwKvPFS36rcCrzxSt-Yg';
    expect(assessIntegrationHealth(input).status).toBe('course-mismatch');
  });

  it('recognizes a canonical alias and a matching course slug when the local opaque ID is absent', () => {
    const input = example();
    input.user.courseEnrollments[0]!.programSlug = 'comptia-a-plus';
    Object.assign(input.user.courseProgress[0]!, {
      programSlug: 'comptia-a-professional-certificate', courseId: null, courseSlug: 'technical-support-fundamentals',
    });
    Object.assign(input.user.courseraCourseProgress[0]!, {
      collectionId: 'JpPZG', programSlug: 'comptia-a-plus', courseraCourseId: '7sBiclFIEeetjQ5ppGVTyA',
    });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'synced', completed: 1 });
  });

  it('never presents an unvalidated versioned track as synced with its legacy collection', () => {
    const input = example();
    const ux = 'ux-design-professional-certificate-google';
    const course = 'aDPeKsbTEeqqzg7nmRt_BQ';
    Object.assign(input.user.courseEnrollments[0]!, { programSlug: ux, curriculumVersion: '2026-approved-v2' });
    Object.assign(input.user.courseProgress[0]!, { programSlug: ux, courseId: course });
    Object.assign(input.user.courseraCourseProgress[0]!, { collectionId: 'h0Rk9', programSlug: ux, courseraCourseId: course });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', completed: 1 });
  });

  it('holds contradictory records even when another course has matching completion evidence', () => {
    const input = example();
    const rows = input.user.courseProgress;
    rows.push({ ...rows[0]!, status: 'IN_PROGRESS', completedAt: null, lastActivityAt: activity });
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('does not use a sync timestamp or a not-started enrollment as learning activity', () => {
    const input = example();
    Object.assign(input.user.courseProgress[0]!, { startedAt: activity, completedAt: null, status: 'NOT_STARTED' });
    Object.assign(input.user.courseraCourseProgress[0]!, { completionTime: null, isCompleted: false });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', lastActivityAt: null, completed: 0 });
  });

  it('does not turn provider downtime or incomplete reads into a negative roster result', () => {
    const input = example();
    expect(assessIntegrationHealth({ ...input, membership: null, coverage: 'failed' })).toMatchObject({
      status: 'sync-failed', membership: 'unknown', completed: 1,
    });
    for (const coverage of ['partial', 'unavailable'] as const) {
      expect(assessIntegrationHealth({ ...input, coverage, membership: null })).toMatchObject({
        status: 'unverified', membership: 'unknown',
      });
    }
    expect(assessIntegrationHealth({ ...input, coverage: 'partial' }).status).toBe('unverified');
    expect(assessIntegrationHealth({ ...input, evidenceTruncated: true })).toMatchObject({
      status: 'unverified', evidenceTruncated: true,
    });
    expect(assessIntegrationHealth({ ...input, membership: null }).membership).toBe('missing');
  });

  it('uses active report evidence only for a listed program with missing state and complete coverage', () => {
    const input = example();
    input.membership = { membershipProgramIds: [COURSERA_UMBRELLA_PROGRAM_ID] };
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', membership: 'listed' });
    input.reportEvidence = 'confirmed';
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'synced', membershipSource: 'report' });
    expect(assessIntegrationHealth({ ...input, reportEvidence: 'conflict' })).toMatchObject({
      status: 'unverified', membership: 'conflict',
    });
    for (const membership of [null, { membershipProgramIds: ['different'] },
      { ...input.membership, membershipState: 'INVITED' }, { ...input.membership, membershipState: 'REMOVED' }]) {
      expect(assessIntegrationHealth({ ...input, membership }).membership).not.toBe('confirmed');
    }
    expect(assessIntegrationHealth({ ...input, coverage: 'partial' }).membership).toBe('unknown');
    expect(assessIntegrationHealth({ ...input, identityConflict: true }).membership).toBe('conflict');
    input.user.courseEnrollments = [];
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'missing-assignment', membership: 'listed' });
  });

  it('refuses stale, ambiguous, or weak identity and membership signals', () => {
    const input = example();
    for (const membership of [
      { membershipState: 'INVITED', membershipProgramIds: [COURSERA_UMBRELLA_PROGRAM_ID] },
      { membershipState: 'ACTIVE' }, { membershipProgramIds: [COURSERA_UMBRELLA_PROGRAM_ID] },
    ]) {
      expect(assessIntegrationHealth({ ...input, membership }).status).toBe('unverified');
    }
    expect(assessIntegrationHealth({ ...input, identityConflict: true })).toMatchObject({
      status: 'unverified', membership: 'conflict',
    });
    input.user.courseraEnrollmentApproved = false;
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.courseraEnrollmentApproved = true;
    input.user.courseraCourseProgress[0]!.contractActive = false;
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('does not credit a shared course taken in a different collection or guess an unknown path', () => {
    const input = example();
    for (const collectionId of ['LVE2h', 'unknown', null]) {
      input.user.courseraCourseProgress[0]!.collectionId = collectionId;
      expect(assessIntegrationHealth(input).status).toBe('unverified');
    }
  });

  it('does not mask ambiguous path or contract evidence with a single valid match', () => {
    const input = example();
    const rows = input.user.courseraCourseProgress;
    rows.push({ ...rows[0]!, collectionId: 'unknown', courseraCourseId: 'new-provider-course' });
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    rows[1] = { ...rows[0]!, isCompleted: false, completionTime: null, contractActive: false };
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('requires a match to the configured Business program, not just any active membership', () => {
    const input = example();
    input.membership = { membershipState: 'MEMBER', membershipProgramIds: ['another-program'] };
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', membership: 'missing' });
  });

  it('flags an unrelated provider course explicitly attributed to the primary collection', () => {
    const input = example();
    input.user.courseraCourseProgress[0]!.courseraCourseId = 'rNyuLa-pEeytqw64hz8ZCw';
    expect(assessIntegrationHealth(input).status).toBe('course-mismatch');
  });

  it('does not use historical or secondary studies as a mismatch against the primary assignment', () => {
    const input = example();
    const other = 'it-support-professional-certificate-ibm';
    const rows = input.user.courseraCourseProgress;
    rows.push({ ...rows[0]!, programSlug: other, courseraCourseId: 'rNyuLa-pEeytqw64hz8ZCw', collectionId: '0lodU' });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'synced', completed: 2 });
    input.user.courseEnrollments.push({ isPrimary: false, programSlug: other, curriculumVersion: 'legacy-v1' });
    expect(assessIntegrationHealth(input).status).toBe('synced');
    rows.shift();
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('holds ambiguous enrollment, unrecognized versions and leftover pointers for review', () => {
    const input = example();
    input.user.courseEnrollments[0]!.curriculumVersion = 'unknown';
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.courseEnrollments = [];
    input.user.enrolledProgram = programSlug;
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', assignment: 'legacy' });
    input.user.courseEnrollments = [programSlug, 'comptia-a-plus'].map((slug) => ({
      programSlug: slug, isPrimary: false, curriculumVersion: 'legacy-v1',
    }));
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('keeps contradictory or one-sided completions out of the fully synced group', () => {
    const input = example();
    input.user.courseProgress[0]!.status = 'IN_PROGRESS';
    input.user.courseProgress[0]!.completedAt = null;
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.courseProgress = [];
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', completed: 1 });
  });

  it('holds a local completion outside the current curriculum for review', () => {
    const input = example();
    const rows = input.user.courseProgress;
    rows.push({ ...rows[0]!, courseId: 'retired-course', courseSlug: 'retired' });
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    rows[1]!.courseId = null;
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('detects a conflicting inactive report for the same ID in either order', () => {
    const input = example();
    const rows = input.user.courseraCourseProgress;
    rows.push({
      ...rows[0]!, courseraCourseId: courseId, lastSyncedAt: new Date('2026-12-19T00:00:00Z'),
      isCompleted: false, completionTime: null, lastActivityTime: null,
    });
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    rows.reverse();
    expect(assessIntegrationHealth(input).status).toBe('unverified');
  });

  it('does not accept a non-complete local record with a completion timestamp', () => {
    const input = example();
    input.user.courseProgress[0]!.status = 'IN_PROGRESS';
    Object.assign(input.user.courseraCourseProgress[0]!, {
      isCompleted: false, completionTime: null, lastActivityTime: activity,
    });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', completed: 0 });
  });

  it('does not count a specialization as a course or report course drift from a program rollup', () => {
    const input = example();
    const rows = input.user.courseraCourseProgress;
    rows.push({ ...rows[0]!, courseraCourseId: 'Specialization~unknown' });
    input.user.courseProgress.push({ ...input.user.courseProgress[0]!, courseId: 'specialization~another' });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'synced', completed: 1 });
  });

  it('ignores removal evidence for activity and counts, but blocks a conflicting active course', () => {
    const input = example();
    const rows = input.user.courseraCourseProgress;
    const removed = { ...rows[0]!, isRemovedFromProgram: true, completionTime: imported, lastActivityTime: imported };
    rows.push({ ...removed, courseraCourseId: 'removed-id', collectionId: 'LVE2h' });
    expect(assessIntegrationHealth(input)).toMatchObject({
      status: 'synced', completed: 1, lastActivityAt: activity.toISOString(),
    });
    rows.push(removed);
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    rows.reverse();
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.courseProgress = [];
    input.user.courseraCourseProgress = [removed];
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', completed: 0, lastActivityAt: null });
  });

  it('only trusts a sole unmarked enrollment when the legacy pointer corroborates it', () => {
    const input = example();
    input.user.courseEnrollments[0]!.isPrimary = false;
    input.user.enrolledProgram = 'it-support-professional-certificate-ibm';
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.enrolledProgram = null;
    expect(assessIntegrationHealth(input).status).toBe('unverified');
    input.user.enrolledProgram = programSlug;
    expect(assessIntegrationHealth(input).status).toBe('synced');
  });

  it('does not confirm a removed learning path with a remaining active course on that same path', () => {
    const input = example();
    const rows = input.user.courseraCourseProgress;
    rows.push({ ...rows[0]!, isRemovedFromProgram: true, courseraCourseId: 'Specialization~gCtwKvPFS36rcCrzxSt-Yg' });
    expect(assessIntegrationHealth(input)).toMatchObject({ status: 'unverified', completed: 1 });
  });
});
