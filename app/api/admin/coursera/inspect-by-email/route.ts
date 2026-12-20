import { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';

import { isReadOnlyPortalAuditHeader } from '@/lib/audit/readOnlyPortalAudit';
import { getUser } from '@/lib/auth/server';
import { isAdminInOrg, isSuperAdmin } from '@/lib/auth/roles';
import {
  getCourseGradebookReports,
  getEnrollmentReports,
  listAllUsers,
  type B4BEnrollmentReport,
  type B4BGradebookReport,
  type B4BUser,
} from '@/lib/coursera/b4bClient';
import { formatProgressPercent, readProgressPercent } from '@/lib/coursera/inspectProgress';
import { emptyXapiReview, getXapiReview, type XapiReview } from '@/lib/coursera/xapiReview';
import { EXACT_EMAIL_CANDIDATE_LIMIT, pickExactEmailMatch } from '@/lib/db/exactEmailMatch';
import { prisma } from '@/lib/db/prisma';
import { getActorOrganizationId, getDefaultOrganizationId } from '@/lib/tenant/organization';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { captureApiError } from '@/lib/observability/captureApiError';

import { withApiGuc } from '@/lib/db/withRequestGuc';

/**
 * GET /api/admin/coursera/inspect-by-email?email=<email>
 *
 * Admin-only "deep inspect" by email. Joins, in one response, every
 * system that knows about a given email so an operator can diagnose
 * the state of a single learner without hopping between five tabs.
 *
 * What it pulls:
 *   - WAP user + profile + roles + enrollments  (tenant-scoped)
 *   - coursera_identity_mappings rows           (mapping table)
 *   - Coursera roster (B4B listAllUsers)        (cap 1000 users)
 *   - Coursera enrollmentReports                (per-course progress)
 *   - Coursera courseGradebookReports           (per-course grading)
 *   - XapiStatement counts                      (local DB)
 *   - coursera_xapi_events review and processing counts (local DB)
 *
 * Then returns a clear `diagnosis: string[]` narrative explaining
 * the state in human terms (e.g. "User is a super-admin; no member-side
 * data on /dashboard is expected").
 *
 * Auth:
 *   - signed in
 *   - admin in the actor's organization (super_admin may see cross-org xAPI)
 *   - Business data only in the provider org, outside read-only audits;
 *     ordinary admins also need an exact local user match
 *
 * Pagination cap:
 *   - Coursera roster pagination capped at `ROSTER_PAGE_CAP` pages of
 *     1000 - if the email isn't found within that window we report
 *     `foundInRoster=null` plus a soft "did-not-find-within-cap" note
 *     in `diagnosis` rather than throwing.
 */

const DEFAULT_PROGRAM_ID = 'TpIlAogTQ8-SJQKIE8PP9w';
const ROSTER_PAGE_CAP = 1; // Each page is 1000; one page covers ≤1000 users.

type IdentityMappingRow = {
  id: string;
  courseraEmail: string | null;
  actorIdentifier: string | null;
  source: string;
  notes: string | null;
  createdAt: Date;
  lastSeenAt: Date | null;
};

type InspectResponse = {
  email: string;
  wap: {
    userId: string | null;
    fullName: string | null;
    organizationId: string | null;
    profileRole: string | null;
    extraRoles: string[];
    isMember: boolean;
    enrollments: Array<{
      courseId: string;
      programSlug: string;
      status: string;
      lastActivityAt: string | null;
    }>;
  };
  mappingUnavailable: boolean;
  identityMappings: Array<{
    id: string;
    courseraEmail: string | null;
    actorIdentifier: string | null;
    source: string;
    notes: string | null;
    createdAt: string;
    lastSeenAt: string | null;
  }>;
  coursera: {
    foundInRoster: boolean | null;
    rosterEntry:
      | {
          externalId: string;
          fullName: string;
          membershipProgramIds: string[];
        }
      | null;
    enrollmentReports: Array<{
      programId: string;
      contentId: string;
      contentType: string;
      isCompleted: boolean;
      overallProgress: number | null;
      lastActivityAt: string | null;
    }>;
    gradebookReports: Array<{
      programId: string;
      courseId: string;
      collectionName: string;
      overallProgress: number | null;
      approxTotalLearningHrs: number;
      lastActivityAt: string | null;
    }>;
  };
  xapiActivity: {
    statementCount: number;
    latestStatementAt: string | null;
    unprocessedCount: number | null;
    review: XapiReview | null;
  };
  diagnosis: string[];
};

function normEmail(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

// Some db:push databases lack the migration-only tables or tenant columns.
// Inspection must never initialize them, bypass scope, or hide other errors.
function unavailableIfMissingSchema(error: unknown): null {
  const failure = error as { code?: string; meta?: { code?: string } } | null;
  if (failure?.code === 'P2010' && (failure.meta?.code === '42P01' || failure.meta?.code === '42703')) {
    return null;
  }
  throw error;
}

function epochToIso(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  // B4B dates may be ms or seconds; treat 10-digit values as seconds.
  const ms = value < 1e12 ? value * 1000 : value;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export const GET = withApiGuc(async (request: NextRequest) => {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let orgId: string;
    try {
      orgId = await getActorOrganizationId(user.id);
    } catch (err) {
      captureApiError(err, { route: 'admin/coursera/inspect-by-email' });
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!(await isAdminInOrg(user.id, orgId))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const url = new URL(request.url);
    const rawEmail = url.searchParams.get('email') ?? '';
    const email = normEmail(rawEmail);
    if (!email || !email.includes('@')) {
      return NextResponse.json(
        { error: 'Provide ?email=<address> with a valid email.' },
        { status: 400 },
      );
    }

    const programId =
      url.searchParams.get('programId')?.trim() ||
      process.env.COURSERA_PROGRAM_ID?.trim() ||
      DEFAULT_PROGRAM_ID;

    // ────────────── WAP side ──────────────
    // Prisma's case-insensitive email filter uses ILIKE; only an exact
    // candidate may authorize local evidence or a provider lookup.
    const candidates = await withTenantScope(orgId, (db) =>
      db.user.findMany({
        where: {
          deletedAt: null,
          email: { equals: email, mode: 'insensitive' },
        },
        take: EXACT_EMAIL_CANDIDATE_LIMIT,
        select: {
          id: true,
          email: true,
          fullName: true,
          organizationId: true,
          enrolledProgram: true,
          profile: { select: { role: true } },
          userRoles: { include: { role: { select: { name: true } } } },
          // Multi-program: pull all the user's enrollments (primary first) for
          // the inspect card. The card today only renders the legacy
          // `wapEnrollments` (CourseProgress rows), so this is informational -
          // a future PR will surface the full enrollment list.
          courseEnrollments: {
            select: {
              organizationId: true,
              programSlug: true,
              isPrimary: true,
              enrolledAt: true,
              updatedAt: true,
            },
            orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
          },
        },
      }),
    );

    const wapUser = pickExactEmailMatch(candidates, email);

    // CourseProgress + MemberProgramProgress: pulled per-user (these tables
    // inherit tenant via the User FK; once we have the userId it's safe).
    let wapEnrollments: InspectResponse['wap']['enrollments'] = [];
    let memberProgramProgressCount = 0;
    if (wapUser) {
      const [progressRows, memberProgressCount] = await Promise.all([
        prisma.$transaction((tx) => tx.courseProgress.findMany({
          where: { userId: wapUser.id },
          select: {
            courseId: true,
            courseSlug: true,
            programSlug: true,
            status: true,
            lastUpdatedAt: true,
          },
          orderBy: { lastUpdatedAt: 'desc' },
          take: 100,
        })),
        prisma.$transaction((tx) => tx.memberProgramProgress.count({ where: { userId: wapUser.id } })),
      ]);
      memberProgramProgressCount = memberProgressCount;
      wapEnrollments = progressRows.map((row) => ({
        courseId: row.courseId ?? row.courseSlug,
        programSlug: row.programSlug,
        status: String(row.status),
        lastActivityAt: row.lastUpdatedAt ? row.lastUpdatedAt.toISOString() : null,
      }));
    }

    const profileRole = wapUser?.profile?.role ?? null;
    const extraRoles = wapUser
      ? wapUser.userRoles.map((ur) => ur.role.name).filter(Boolean)
      : [];
    const isMember = (wapEnrollments.length > 0) || memberProgramProgressCount > 0;
    // Imported progress is not proof that a counselor assigned this program.
    const hasAssignment = wapUser && (wapUser.courseEnrollments.length
      ? wapUser.courseEnrollments.some((row) => row.organizationId === orgId)
      : Boolean(wapUser.enrolledProgram));

    // ────────────── Identity mappings ──────────────
    // Only return identity mappings for users in the caller's organization.
    // If no WAP user exists in this org, local mapping/xAPI data is empty
    // (super-admins bypass and see all data).
    const isSuper = await isSuperAdmin(user.id);
    let mappingRows: IdentityMappingRow[] | null = [];
    if (wapUser || isSuper) {
      if (isSuper) {
        mappingRows = await prisma.$transaction((tx) => tx.$queryRaw<IdentityMappingRow[]>`
          SELECT
            id,
            coursera_email AS "courseraEmail",
            actor_identifier AS "actorIdentifier",
            source,
            notes,
            created_at AS "createdAt",
            last_seen_at AS "lastSeenAt"
          FROM coursera_identity_mappings
          WHERE LOWER(coursera_email) = ${email}
             OR (${wapUser?.id ?? null}::text IS NOT NULL AND user_id = ${wapUser?.id ?? null}::text)
          ORDER BY created_at DESC
          LIMIT 50
        `).catch(unavailableIfMissingSchema);
      } else {
        mappingRows = await prisma.$transaction((tx) => tx.$queryRaw<IdentityMappingRow[]>`
          SELECT
            id,
            coursera_email AS "courseraEmail",
            actor_identifier AS "actorIdentifier",
            source,
            notes,
            created_at AS "createdAt",
            last_seen_at AS "lastSeenAt"
          FROM coursera_identity_mappings
          WHERE organization_id = ${orgId}
            AND user_id IN (SELECT id FROM users WHERE organization_id = ${orgId} AND deleted_at IS NULL)
            AND (
              LOWER(coursera_email) = ${email}
              OR (${wapUser?.id ?? null}::text IS NOT NULL AND user_id = ${wapUser?.id ?? null}::text)
            )
          ORDER BY created_at DESC
          LIMIT 50
        `).catch(unavailableIfMissingSchema);
      }
    }

    // One provider account serves the default org. Super-admins may inspect
    // provider-only users there; an audit must never contact the provider.
    let canReadProvider = false;
    if (!isReadOnlyPortalAuditHeader(request.headers) && (isSuper || wapUser)) {
      try {
        canReadProvider = orgId === await getDefaultOrganizationId({ readOnlyAudit: true });
      } catch (err) {
        captureApiError(err, {
          route: 'admin/coursera/inspect-by-email',
          extra: { stage: 'provider-org' },
        });
      }
    }

    let rosterMatch: B4BUser | null = null;
    let rosterIncomplete = false;
    let rosterUnavailable = !canReadProvider;
    const enrollmentReports: B4BEnrollmentReport[] = [];
    let gradebookReports: B4BGradebookReport[] = [];
    let reportsIncomplete = false;
    if (canReadProvider) {
      try {
        const roster = await listAllUsers({ pageLimit: 1000, safetyCap: ROSTER_PAGE_CAP });
        rosterMatch = roster.elements.find((u) => normEmail(u.email) === email) ?? null;
        rosterIncomplete = !rosterMatch && !roster.complete;
      } catch (err) {
        captureApiError(err, {
          route: 'admin/coursera/inspect-by-email',
          extra: { stage: 'roster' },
        });
        rosterUnavailable = true;
      }

      try {
        // Enrollment reports: prefer byUserProgramId for the configured program;
        // also fall back to byProgramId so we can client-side-filter for any
        // additional programs the learner is in.
        const [byUser, byProgram, gradebook] = await Promise.allSettled([
          getEnrollmentReports({
            byUserProgramId: true,
            programId,
            externalId: email,
            limit: 200,
          }),
          getEnrollmentReports({ byProgramId: true, programId, limit: 1000 }),
          getCourseGradebookReports({ emailOrExternalId: email, limit: 200 }),
        ]);

        if (byUser.status === 'fulfilled') {
          enrollmentReports.push(...byUser.value.elements);
        }
        if (byProgram.status === 'fulfilled') {
          // Filter the program-wide pull down to this learner's email/externalId.
          const filtered = byProgram.value.elements.filter((r) => {
            const reportEmail = normEmail(r.email ?? r.externalId ?? '');
            return reportEmail === email || normEmail(r.externalId) === email;
          });
          // Avoid duplicating rows already returned by byUser.
          const seen = new Set(
            enrollmentReports.map((r) => `${r.programId}:${r.contentId}`),
          );
          for (const row of filtered) {
            const key = `${row.programId}:${row.contentId}`;
            if (!seen.has(key)) {
              enrollmentReports.push(row);
              seen.add(key);
            }
          }
        }

        if (gradebook.status === 'fulfilled') {
          gradebookReports = gradebook.value.elements;
        }
        reportsIncomplete = [byUser, byProgram, gradebook].some((result) => result.status === 'rejected');
      } catch (err) {
        captureApiError(err, {
          route: 'admin/coursera/inspect-by-email',
          extra: { stage: 'reports' },
        });
        reportsIncomplete = true;
      }
    }

    // ────────────── xAPI activity ──────────────
    // Scope xAPI queries to the WAP user's organization. If no WAP user in
    // this org, only super-admins see xAPI data (empty for regular admins).
    let statementAgg = 0;
    let statementLatest: Date | null = null;
    let review: XapiReview | null = emptyXapiReview();

    if (wapUser || isSuper) {
      const orgFilter = isSuper ? null : orgId;
      const [aggregate] = await prisma.$transaction((tx) => tx.$queryRaw<Array<{ count: bigint; latest: Date | null }>>`
        SELECT COUNT(*) AS count, MAX(created_at) AS latest
        FROM xapi_statements
        WHERE LOWER(actor_email) = ${email}
          ${orgFilter !== null ? Prisma.sql`AND organization_id = ${orgFilter}` : Prisma.empty}
      `);
      statementAgg = Number(aggregate?.count ?? 0);
      statementLatest = aggregate?.latest ?? null;
      review = await getXapiReview(email, orgFilter).catch(unavailableIfMissingSchema);
    }

    // ────────────── Diagnosis narrative ──────────────
    const diagnosis: string[] = [];

    if (!wapUser) {
      diagnosis.push(
        `No WAP user exists for ${email} in this organization. They have never signed up here, or were deleted.`,
      );
    } else if (profileRole === 'super_admin') {
      diagnosis.push(
        `User is a super-admin (platform role); no member-side data is rendered on /dashboard. This is expected for staff.`,
      );
    } else if (profileRole === 'admin') {
      diagnosis.push(
        `User is an org admin; member-side data is not expected unless they are also enrolled in a program.`,
      );
    } else if (!hasAssignment) {
      diagnosis.push(
        isMember
          ? 'WorkforceAP has learning progress but no current program assignment. Verify the roster and funding before assigning a program.'
          : 'WorkforceAP has no current program assignment for this account.',
      );
    }

    if (!canReadProvider) {
      diagnosis.push('Coursera roster and reports are unavailable for this lookup.');
    } else if (rosterUnavailable) {
      diagnosis.push('Coursera roster is unavailable. Membership could not be verified.');
    } else if (rosterMatch) {
      const programs = Array.isArray(rosterMatch.membershipProgramIds)
        ? rosterMatch.membershipProgramIds
        : [];
      diagnosis.push(
        `Coursera knows this email (externalId=${rosterMatch.externalId ?? rosterMatch.id ?? '?'}; ${programs.length} program membership(s)).`,
      );
      if (!wapUser) {
        diagnosis.push(
          `Coursera knows this learner but no WAP user exists. Click "Add to WorkforceAP" to provision the WAP account and bind the mapping.`,
        );
      }
    } else {
      if (rosterIncomplete) {
        diagnosis.push(
          'The Coursera roster scan was incomplete. Check the full roster before deciding membership.',
        );
      } else {
        diagnosis.push(
          'No exact email match was found on the Coursera roster. Check for an alternate email before taking action.',
        );
      }
      if (!rosterIncomplete && mappingRows?.length) {
        diagnosis.push(
          'An identity mapping exists. Verify the mapped Coursera address.',
        );
      }
    }

    if (enrollmentReports.length > 0) {
      const completed = enrollmentReports.filter((r) => r.isCompleted).length;
      const measured = enrollmentReports.map((row) => readProgressPercent(row.overallProgress))
        .filter((value): value is number => value !== null);
      const average = measured.length
        ? formatProgressPercent(measured.reduce((sum, value) => sum + value, 0) / measured.length)
        : 'unavailable';
      const coverage = measured.length && measured.length < enrollmentReports.length
        ? ` (based on ${measured.length} reported values)` : '';
      diagnosis.push(
        `Coursera shows ${enrollmentReports.length} enrollment report row(s); ${completed} completed; average progress ${average}${coverage}.`,
      );
    } else if (rosterMatch && !reportsIncomplete) {
      diagnosis.push(
        `Coursera roster has them but no enrollmentReports rows came back for program ${programId}. They may be in a different program or not yet started any course.`,
      );
    }

    if (mappingRows === null) {
      diagnosis.push('Identity mappings are unavailable in this environment.');
    }
    if (review === null) {
      diagnosis.push('xAPI event review is unavailable in this environment.');
    } else if (statementAgg > 0 || review.total > 0) {
      const unknown = review.unknown ? ` · ${review.unknown} unknown` : '';
      diagnosis.push(
        `xAPI: ${statementAgg} local statement(s); ${review.total} flagged events · ${review.pending} pending · ${review.processed} already processed${unknown}.`,
      );
    }

    if (
      wapUser &&
      isMember &&
      hasAssignment &&
      rosterMatch &&
      enrollmentReports.length > 0 &&
      profileRole !== 'super_admin' &&
      profileRole !== 'admin'
    ) {
      diagnosis.push(
        'WorkforceAP has a program assignment and Coursera returned course activity. Compare the program and course IDs before confirming credit.',
      );
    }

    if (reportsIncomplete) {
      diagnosis.push('Some Coursera reports are unavailable. Course activity may be incomplete.');
    }

    // ────────────── Response shape ──────────────
    const response: InspectResponse = {
      email,
      wap: {
        userId: wapUser?.id ?? null,
        fullName: wapUser?.fullName ?? null,
        organizationId: wapUser?.organizationId ?? null,
        profileRole,
        extraRoles,
        isMember,
        enrollments: wapEnrollments,
      },
      mappingUnavailable: mappingRows === null,
      identityMappings: (mappingRows ?? []).map((row) => ({
        id: row.id,
        courseraEmail: row.courseraEmail,
        actorIdentifier: row.actorIdentifier,
        source: row.source,
        notes: row.notes,
        createdAt: row.createdAt.toISOString(),
        lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
      })),
      coursera: {
        foundInRoster: rosterUnavailable || rosterIncomplete ? null : Boolean(rosterMatch),
        rosterEntry: rosterMatch
          ? {
              externalId: rosterMatch.externalId ?? rosterMatch.id ?? '',
              fullName: rosterMatch.fullName ?? '',
              membershipProgramIds: Array.isArray(rosterMatch.membershipProgramIds)
                ? rosterMatch.membershipProgramIds
                : [],
            }
          : null,
        enrollmentReports: enrollmentReports.map((r) => ({
          programId: r.programId,
          contentId: r.contentId,
          contentType: r.contentType ?? '',
          isCompleted: Boolean(r.isCompleted),
          overallProgress: readProgressPercent(r.overallProgress),
          lastActivityAt: epochToIso(r.lastActivity),
        })),
        gradebookReports: gradebookReports.map((r) => {
          // Coursera's gradebook payload has slightly different shapes per
          // tenant; pull both well-known keys with a permissive fallback.
          const raw = r as unknown as Record<string, unknown>;
          const courseId =
            (typeof raw.courseId === 'string' && raw.courseId) ||
            (typeof raw.contentId === 'string' && (raw.contentId as string)) ||
            '';
          const collectionName =
            (typeof raw.courseName === 'string' && (raw.courseName as string)) ||
            (typeof raw.contentName === 'string' && (raw.contentName as string)) ||
            '';
          const hours =
            typeof raw.totalLearningHours === 'number'
              ? (raw.totalLearningHours as number)
              : typeof raw.approxTotalLearningHrs === 'number'
                ? (raw.approxTotalLearningHrs as number)
                : 0;
          const lastActivity =
            typeof raw.lastActivity === 'number'
              ? epochToIso(raw.lastActivity as number)
              : null;
          return {
            programId: typeof r.programId === 'string' ? r.programId : '',
            courseId,
            collectionName,
            overallProgress: readProgressPercent(raw.overallProgress),
            approxTotalLearningHrs: hours,
            lastActivityAt: lastActivity,
          };
        }),
      },
      xapiActivity: {
        statementCount: statementAgg,
        latestStatementAt: statementLatest?.toISOString() ?? null,
        unprocessedCount: review?.pending ?? null,
        review,
      },
      diagnosis,
    };

    return NextResponse.json(response, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('/admin/coursera/inspect-by-email:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
