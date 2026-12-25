import 'server-only';

import { prisma } from '@/lib/db/prisma';
import { auditLog } from '@/lib/audit';
import { createNotification } from '@/lib/notifications/create';
import { awardPoints } from '@/lib/member/points';
import { withTenantScope } from '@/lib/tenant/withTenantScope';

/**
 * One writer for the PlacementRecord a job application produces.
 *
 * Two paths learn about a hire from an application:
 *
 *   - the EMPLOYER marks a `JobPostingApplication` hired
 *     (lib/employer/applicationStatusEffects.ts), and
 *   - the MEMBER confirms an offer on their own `JobApplication` tracker row
 *     (app/(portal)/dashboard/placementAction.ts).
 *
 * Until 2026-09-22 only the employer path stood up a PlacementRecord; the
 * member's confirmation wrote an event and stopped, so a self-reported hire
 * never reached the 30/60/90-day retention check-ins
 * (lib/cron/placement-surveys.ts), the First 90 Days card (now on the kit
 * home, components/portal/kit/pages/member/MemberHomeKit.tsx) or any
 * placement count. Both paths now
 * come through here.
 *
 * ## Idempotency
 *
 * `PlacementRecord.userId` is `@unique` — one row per member, and the schema
 * has no application/employer foreign key on the row. That unique key is the
 * idempotency key: a second confirmation of any kind finds the existing row
 * and never creates another.
 *
 * ## Verification semantics (unchanged)
 *
 * The schema's only verification flag is `startDateVerified`, and its
 * meaning is "a counselor or admin confirmed start date and wage for funder
 * reporting" (app/api/admin/members/[id]/placed-outcome/route.ts sets it;
 * lib/admin/funderProgramMetrics.ts, lib/cron/wioa-report.ts and the partner
 * payout eligibility read it). Neither an employer nor a member can set it:
 * an employer knows the hire happened, not the start date and wage the
 * funder definitions hinge on. So every row written here is
 * `startDateVerified: false` with `placedBy: null` (auto-created, not
 * staff-entered), and the source is recorded in `notes` plus the audit log.
 *
 * When the employer confirms a hire the member already reported at the
 * same employer, the SAME row is corroborated in place — employer name and
 * job title take the employer's values (authoritative over the member's
 * free-typed tracker strings) and a dated line is appended to `notes`. A
 * row a counselor or admin entered (`placedBy` set) or already verified is
 * never touched. A still-running row that names a different employer is
 * also left alone (`reported_to_staff`); corroboration must not overwrite it.
 *
 * ## A hire the row does not match
 *
 * One row per member means a second job has nowhere to go. When the row on
 * file has ended (separated / not retained) or names a different employer, the
 * reported hire is not "already on record": the row is left exactly as it is
 * (an ended placement is never overwritten) and the member's counselor, or
 * the organization's admins when there is none, are told so staff can record
 * the new job. That outcome is `reported_to_staff`.
 */

export type PlacementSource = 'member_self_report' | 'employer_hired';

export type RecordPlacementOutcome =
  /** No row existed for the member; one was created (unverified). */
  | 'created'
  /** The member had already self-reported; the employer confirmed the same hire on that row. */
  | 'corroborated'
  /** A row already existed (staff-entered, verified, or already recorded from this source); nothing written. */
  | 'unchanged'
  /**
   * A row exists that this hire does not match (it has ended, or names another
   * employer). The row is left untouched and staff are told so they can record
   * the new job.
   */
  | 'reported_to_staff';

export type RecordPlacementResult = {
  outcome: RecordPlacementOutcome;
  placement: { id: string; employerName: string; jobTitle: string };
};

/** Leads every note this writer leaves on a member's own confirmation; `isMemberReportedPlacement` keys on it. */
export const MEMBER_SELF_REPORT_PREFIX = 'Member-reported:';
export const MEMBER_SELF_REPORT_NOTE = `${MEMBER_SELF_REPORT_PREFIX} created when the member confirmed accepting this offer on their dashboard. Verify start date and wage.`;
export const EMPLOYER_HIRED_NOTE =
  'Auto-created when the employer marked this application hired. Verify start date and wage.';
/** Prefix of the note line appended when an employer confirms a member-reported hire. Also the repeat guard. */
export const EMPLOYER_CORROBORATION_MARKER = 'Employer confirmed this hire';

export const PLACEMENT_SOURCE_LABEL: Record<PlacementSource, string> = {
  member_self_report: 'member self-report',
  employer_hired: 'employer marked hired',
};

/**
 * True for a row this writer created from the member's own confirmation and
 * that no counselor/admin has since verified. Staff lists use it to tell a
 * self-report apart from a staff-entered or employer-created pending row:
 * the schema has no source column, so the marker is the note this writer
 * wrote plus the absence of `placedBy`. An employer corroboration appends to
 * that note and keeps the row member-reported until it is verified.
 */
export function isMemberReportedPlacement(row: {
  placedBy: string | null;
  startDateVerified: boolean;
  notes: string | null;
}): boolean {
  return row.placedBy === null && !row.startDateVerified && (row.notes ?? '').startsWith(MEMBER_SELF_REPORT_PREFIX);
}

export type RecordPlacementArgs = {
  /** The member who was hired. */
  userId: string;
  employerName: string;
  jobTitle: string;
  source: PlacementSource;
  /**
   * `job_applications.id` for the member path, `job_postings_applications.id`
   * for the employer path. Audit metadata only — the schema has no FK.
   */
  applicationId: string;
  /** Who triggered the write: the member, or the employer's user (null when unknown). */
  actorUserId: string | null;
  now?: Date;
};

export async function recordPlacementFromApplication(args: RecordPlacementArgs): Promise<RecordPlacementResult> {
  const { userId, employerName, jobTitle, source, applicationId, actorUserId } = args;
  const now = args.now ?? new Date();

  const existing = await findExistingPlacement(userId);
  if (existing) return reconcileExistingPlacement(existing, args, now);

  const student = await prisma.user.findUnique({
    where: { id: userId },
    select: { enrolledProgram: true },
  });

  let placement: RecordPlacementResult['placement'];
  try {
    placement = await prisma.placementRecord.create({
      data: {
        userId,
        employerName,
        jobTitle,
        programSlug: student?.enrolledProgram ?? null,
        placedAt: now,
        // Unverified until a counselor confirms start date/wage — this row
        // exists so the retention pipeline and placement counts don't miss the
        // hire, not to assert unconfirmed facts as ground truth.
        startDateVerified: false,
        notes: source === 'member_self_report' ? MEMBER_SELF_REPORT_NOTE : EMPLOYER_HIRED_NOTE,
      },
      select: { id: true, employerName: true, jobTitle: true },
    });
  } catch (err) {
    // The member and the employer confirmed at the same moment: both read no
    // row, one create won the unique index on userId. Reconcile against the
    // winner instead of surfacing the loser as a failure, so the employer's
    // corroboration (or the member's claim) is not lost to the race.
    if (!isUniqueViolation(err)) throw err;
    const raced = await findExistingPlacement(userId);
    if (!raced) throw err;
    return reconcileExistingPlacement(raced, args, now);
  }

    // WIOA grant claims need a tamper-evident change history (AUDIT H-DEP4);
    // same action/targetType as the admin create route so one query lists
    // every placement creation regardless of who triggered it.
    await auditLog({
      actorUserId,
      action: 'placement_create',
      targetType: 'placement_record',
      targetId: placement.id,
      metadata: {
        memberId: userId,
        source,
        applicationId,
        employerName: placement.employerName,
        jobTitle: placement.jobTitle,
        startDateVerified: false,
        autoCreated: true,
      },
    });

    // Idempotent per (userId, event, entityId); the row is unique per member
    // so a member can earn this once however the hire was recorded.
    void awardPoints(userId, 'placement_recorded', placement.id).catch(() => {});

    await notifyPlacementRecorded({ userId, placement, source });

    return { outcome: 'created', placement };
}

type ExistingPlacement = {
  id: string;
  employerName: string;
  jobTitle: string;
  notes: string | null;
  placedBy: string | null;
  startDateVerified: boolean;
  retentionStatus: string | null;
  retentionDecision: string | null;
};

async function findExistingPlacement(userId: string): Promise<ExistingPlacement | null> {
  return prisma.placementRecord.findUnique({
    where: { userId },
    select: {
      id: true,
      employerName: true,
      jobTitle: true,
      notes: true,
      placedBy: true,
      startDateVerified: true,
      retentionStatus: true,
      retentionDecision: true,
    },
  });
}

const LEGAL_SUFFIXES = new Set(['inc', 'llc', 'ltd', 'corp', 'corporation', 'co', 'company']);

function normalizeEmployer(name: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1 && words[0] === 'the') words.shift();
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join('');
}

/**
 * Whether two employer names are the same employer written differently:
 * case, accents, punctuation, "&" vs "and", a leading "The" and trailing
 * legal suffixes ("Inc.", "LLC", "Corp", "Company"...) are ignored.
 * "Acme, Inc." equals "ACME"; "Acme" does not equal "Acme Staffing". A miss
 * only costs staff one extra heads-up, so this errs towards "different".
 */
export function sameEmployer(a: string, b: string): boolean {
  const left = normalizeEmployer(a);
  const right = normalizeEmployer(b);
  return left !== '' && left === right;
}

/** Prisma's unique-constraint code, matched the way lib/member/points.ts and lib/member/referrals.ts do. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * The member already has a row. An employer 'hired' on the member's own
 * unverified, still-running self-report corroborates that row in place only
 * when it names the same employer. A hire that does not match the row (it has
 * ended, or names another employer) leaves the row alone and tells staff
 * (`reported_to_staff`). Every other case (staff-entered, verified, already
 * corroborated, or a repeat of the same job) leaves the row alone and reports
 * `unchanged`.
 */
async function reconcileExistingPlacement(
  existing: ExistingPlacement,
  args: RecordPlacementArgs,
  now: Date,
): Promise<RecordPlacementResult> {
  const { userId, employerName, jobTitle, source, applicationId, actorUserId } = args;
  const alreadyCorroborated = (existing.notes ?? '').includes(EMPLOYER_CORROBORATION_MARKER);
  const staffOwned = existing.placedBy !== null || existing.startDateVerified;
  const ended = existing.retentionStatus === 'separated' || existing.retentionDecision === 'not_retained';
  const sameJob = sameEmployer(existing.employerName, employerName);

  if (source === 'employer_hired' && !staffOwned && !alreadyCorroborated && !ended && sameJob) {
    const corroborationLine = `${EMPLOYER_CORROBORATION_MARKER} on ${now.toISOString().slice(0, 10)} (application ${applicationId}); the member had reported it as ${existing.employerName} / ${existing.jobTitle}.`;
    const placement = await prisma.placementRecord.update({
      where: { id: existing.id },
      data: {
        employerName,
        jobTitle,
        notes: existing.notes ? `${existing.notes}\n${corroborationLine}` : corroborationLine,
      },
      select: { id: true, employerName: true, jobTitle: true },
    });

    await auditLog({
      actorUserId,
      action: 'placement_update',
      targetType: 'placement_record',
      targetId: placement.id,
      metadata: {
        memberId: userId,
        source,
        applicationId,
        corroborated: true,
        previousEmployerName: existing.employerName,
        previousJobTitle: existing.jobTitle,
        employerName: placement.employerName,
        jobTitle: placement.jobTitle,
        // Still a counselor's call: the employer confirmed the hire, not the start date or wage.
        startDateVerified: false,
      },
    });

    await notifyCounselorToVerify({
      userId,
      placement,
      body: `The employer confirmed the hire a member you counsel reported at ${placement.employerName} (${placement.jobTitle}). Confirm start date and wage for funder reporting.`,
    });

    return { outcome: 'corroborated', placement };
  }

  if (ended || !sameJob) {
    // The row is one per member and this hire is not that job. Change nothing;
    // tell staff so they can record the new job (or dismiss it).
    const reported = `${employerName} (${jobTitle})`;
    const onFile = `${existing.employerName}${ended ? ', marked as ended' : ''}`;
    const tail = `Their placement on file is ${onFile}. Nothing was changed automatically. Update the placement record if this is a new job.`;
    // Staff first: the notice is the point of this branch, and a failed audit
    // write must not be the reason nobody hears about the job.
    const staffNotified = await notifyStaffOfNewHire({
      userId,
      memberBody:
        source === 'member_self_report'
          ? `A member you counsel reported accepting an offer at ${reported}. ${tail}`
          : `An employer marked a member you counsel hired at ${reported}. ${tail}`,
      adminBody:
        source === 'member_self_report'
          ? `A member with no counselor reported accepting an offer at ${reported}. ${tail}`
          : `An employer marked a member with no counselor hired at ${reported}. ${tail}`,
    });

    await auditLog({
      actorUserId,
      action: 'placement_new_hire_reported',
      targetType: 'placement_record',
      targetId: existing.id,
      metadata: {
        memberId: userId,
        source,
        applicationId,
        reportedEmployerName: employerName,
        reportedJobTitle: jobTitle,
        onFileEmployerName: existing.employerName,
        onFileJobTitle: existing.jobTitle,
        onFileEnded: ended,
        staffNotified,
      },
    });

    // Nobody to tell is a failure, not "sent to your team": both callers catch
    // this, report it, and the member is told the report needs staff review.
    if (staffNotified === 0) {
      throw new Error('A new hire was reported but there is no active counselor or organization admin to notify');
    }

    return {
      outcome: 'reported_to_staff',
      placement: { id: existing.id, employerName: existing.employerName, jobTitle: existing.jobTitle },
    };
  }

  return {
    outcome: 'unchanged',
    placement: { id: existing.id, employerName: existing.employerName, jobTitle: existing.jobTitle },
  };
}

async function notifyPlacementRecorded(args: {
  userId: string;
  placement: { id: string; employerName: string; jobTitle: string };
  source: PlacementSource;
}): Promise<void> {
  const { userId, placement, source } = args;

  await createNotification({
    userId,
    type: 'placement',
    title: 'Placement recorded',
    body: `We've logged your placement at ${placement.employerName}. Your counselor will follow up to confirm details.`,
    data: { link: '/dashboard' },
  });

  await notifyCounselorToVerify({
    userId,
    placement,
    body:
      source === 'member_self_report'
        ? `A member you counsel reported accepting an offer at ${placement.employerName} (${placement.jobTitle}). Confirm start date and wage for funder reporting.`
        : `A member you counsel was marked hired at ${placement.employerName} (${placement.jobTitle}). Confirm start date and wage for funder reporting.`,
  });
}

const NEW_HIRE_TITLE = 'Member reported a new job — update their placement';
const ADMIN_NOTIFY_CAP = 25;

/**
 * Tells the member's counselor; with none who can act on it (no assignment, a
 * deactivated counselor or a deleted account), the admins of the member's
 * organization: the same two lookups lib/cron/at-risk-alerts.ts uses. Returns
 * how many staff were told. One notification per report, never de-duplicated:
 * the title is shared, so de-duplicating would let one member's report replace
 * another's.
 */
async function notifyStaffOfNewHire(args: { userId: string; memberBody: string; adminBody: string }): Promise<number> {
  const { userId } = args;
  const assignment = await prisma.counselorAssignment.findFirst({
    where: { memberId: userId, active: true, counselor: { active: true, user: { deletedAt: null } } },
    orderBy: { assignedAt: 'desc' },
    select: { counselor: { select: { userId: true } } },
  });
  if (assignment?.counselor.userId) {
    await createNotification({
      userId: assignment.counselor.userId,
      type: 'placement',
      title: NEW_HIRE_TITLE,
      body: args.memberBody,
      data: { link: `/counselor/students/${userId}` },
    });
    return 1;
  }

  const member = await prisma.user.findUnique({ where: { id: userId }, select: { organizationId: true } });
  const organizationId = member?.organizationId;
  if (!organizationId) return 0;
  const admins = await withTenantScope(organizationId, (db) => db.user.findMany({
    where: {
      organizationId,
      deletedAt: null,
      OR: [
        { profile: { role: { in: ['admin', 'super_admin'] } } },
        { userRoles: { some: { role: { name: { in: ['admin', 'super_admin'] } } } } },
      ],
    },
    select: { id: true },
    take: ADMIN_NOTIFY_CAP,
  }));
  for (const admin of admins) {
    await createNotification({
      userId: admin.id,
      type: 'placement',
      title: NEW_HIRE_TITLE,
      body: args.adminBody,
      data: { link: `/admin/members/${userId}` },
    });
  }
  return admins.length;
}

async function notifyCounselorToVerify(args: {
  userId: string;
  placement: { id: string };
  body: string;
}): Promise<void> {
  const assignment = await prisma.counselorAssignment.findFirst({
    where: { memberId: args.userId, active: true },
    select: { counselor: { select: { userId: true } } },
  });
  if (!assignment?.counselor.userId) return;
  await createNotification({
    userId: assignment.counselor.userId,
    type: 'placement',
    title: 'Member placed — verify details',
    body: args.body,
    data: { link: `/counselor/students/${args.userId}` },
  });
}
