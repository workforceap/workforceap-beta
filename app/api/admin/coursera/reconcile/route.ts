import { NextRequest, NextResponse } from 'next/server';

import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { isReadOnlyPortalAuditHeader } from '@/lib/audit/readOnlyPortalAudit';
import { getUser } from '@/lib/auth/server';
import { resolveCourseraProgramId } from '@/lib/coursera/configCore';
import { isAdminInOrg, isSuperAdmin } from '@/lib/auth/roles';
import { listUsers, type B4BUser } from '@/lib/coursera/b4bClient';
import { assessIntegrationHealth, reportProgramId, type HealthInput, type HealthStatus } from '@/lib/coursera/integrationHealth';
import { loadProgramMembershipEvidence } from '@/lib/coursera/programMembershipEvidence';
import type { IntegrationReport } from '@/lib/coursera/integrationReport';
import { resolveUserIdsByCourseraEmails } from '@/lib/coursera/resolveUserIdByEmail';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { captureApiError } from '@/lib/observability/captureApiError';
import { getActorOrganizationId, getDefaultOrganizationId } from '@/lib/tenant/organization';
import { withTenantScope } from '@/lib/tenant/withTenantScope';

const route = 'admin/coursera/reconcile';
const pageSize = 1000;
const evidenceLimit = 100;
const priority: Record<HealthStatus, number> = {
  'missing-assignment': 0, 'course-mismatch': 1, 'sync-failed': 2, unverified: 3, synced: 4,
};

function respond(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

type Roster = { coverage: HealthInput['coverage']; users: B4BUser[] };

// The Business client parses the page envelope but does not validate its rows.
function validRosterRow(row: B4BUser) {
  return row !== null && typeof row === 'object' && !Array.isArray(row) &&
    [row.email, row.id, row.externalId, row.fullName, row.membershipState]
      .every((value) => value == null || typeof value === 'string') &&
    (row.membershipProgramIds == null || (Array.isArray(row.membershipProgramIds) &&
      row.membershipProgramIds.every((value) => typeof value === 'string')));
}

// The deployment has a single Business account. Never query it for a different
// tenant, even if the signed-in user is a platform administrator.
async function readRoster(orgId: string, req: NextRequest): Promise<Roster> {
  const users: B4BUser[] = [];
  const deadline = Date.now() + 12_000;
  let start = 0;
  let total: number | undefined;
  let promisedPage = false;
  try {
    if (isReadOnlyPortalAuditHeader(req.headers) || orgId !== await getDefaultOrganizationId({ readOnlyAudit: true })) {
      return { coverage: 'unavailable', users: [] };
    }
    // Keep pagination explicit: a provider can cap pages below the requested
    // size and still return a next offset. Never infer absence on a partial scan.
    for (let page = 0; page < 10 && Date.now() < deadline && !req.signal.aborted; page++) {
      const { elements, paging } = await listUsers({ start, limit: pageSize });
      if (!elements.every(validRosterRow)) return { coverage: 'failed', users: [] };
      if (promisedPage && !elements.length) break;
      promisedPage = paging.next != null;
      users.push(...elements);
      const end = start + elements.length;
      if (total !== undefined && paging.total !== total) break;
      total = paging.total;
      if (total != null && (end > total || (end === total && promisedPage))) break;
      if (paging.next == null && (paging.total == null ? elements.length < pageSize : end === paging.total)) {
        return { coverage: 'complete', users };
      }
      if (!elements.length || (paging.next != null && paging.next !== end)) break;
      start = end;
    }
    return { coverage: 'partial', users };
  } catch (error) {
    captureApiError(error, { route });
    return { coverage: 'failed', users: [] };
  }
}

async function loadMembers(orgId: string, limit: number, offset: number) {
  const where = { ...MEMBER_ONLY_WHERE, organizationId: orgId, deletedAt: null };
  return withTenantScope(orgId, async (db) => Promise.all([
    db.user.count({ where }),
    db.user.findMany({
      where, orderBy: { id: 'asc' }, skip: offset, take: limit,
      select: {
        id: true, fullName: true, email: true, enrolledProgram: true, courseraEnrollmentApproved: true,
        // Only use the count to distinguish true legacy accounts from transfers.
        // Never read another organization's enrollment details into this report.
        _count: { select: { courseEnrollments: true } },
        courseEnrollments: {
          where: { organizationId: orgId },
          select: { programSlug: true, curriculumVersion: true, isPrimary: true },
        },
        // CourseProgress is scoped through its current parent, not by email.
        courseProgress: {
          orderBy: [{ lastActivityAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
          take: evidenceLimit + 1,
          select: {
            programSlug: true, courseId: true, courseSlug: true, status: true,
            completedAt: true, lastActivityAt: true, startedAt: true,
          },
        },
        courseraCourseProgress: {
          where: { organizationId: orgId },
          orderBy: [{ lastActivityTime: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
          take: evidenceLimit + 1,
          select: {
            externalEmail: true, courseraCourseId: true, isRemovedFromProgram: true, programSlug: true,
            collectionId: true, contractActive: true,
            lastActivityTime: true, completionTime: true, isCompleted: true, lastSyncedAt: true,
          },
        },
      },
    }),
  ]));
}

// Resolve both direct addresses and explicit aliases in the same org. Multiple
// provider identities for one portal user need review, not "first match wins".
async function matchRoster(orgId: string, roster: B4BUser[], members: Awaited<ReturnType<typeof loadMembers>>[1]) {
  const matches = new Map<string, B4BUser>();
  const conflicts = new Set<string>();
  const byEmail = new Map(members.map((m) => [m.email.trim().toLowerCase(), m.id]));
  if (roster.length) {
    const emails = roster.map((entry) => entry.email?.trim().toLowerCase() ?? '');
    const addresses = new Set(emails);
    const externalIds = roster.map((entry) => {
      const value = entry.externalId?.trim() ?? '';
      if (!value.includes('@')) return value;
      addresses.add(value.toLowerCase());
      return value.toLowerCase();
    });
    for (const member of members) {
      for (const row of member.courseraCourseProgress) {
        if (row.externalEmail) addresses.add(row.externalEmail.trim().toLowerCase());
      }
    }
    const resolved = await resolveUserIdsByCourseraEmails([...addresses], { organizationId: orgId });
    // A previously linked import can outlive reassignment of an address.
    for (const member of members) {
      if (member.courseraCourseProgress.some((row) =>
        row.externalEmail != null && resolved.get(row.externalEmail.trim().toLowerCase()) !== member.id)) {
        conflicts.add(member.id);
      }
    }
    // Include rows without portal accounts and rows outside the current
    // learner batch. A report can identify somebody by external ID alone.
    const owners = new Map<string, number>();
    for (const [i, email] of emails.entries()) {
      const id = resolved.get(email);
      const directId = byEmail.get(email);
      if (directId && directId !== id) conflicts.add(directId);
      const external = externalIds[i];
      const externalEmail = external.includes('@') ? external : '';
      if (externalEmail && resolved.get(externalEmail) !== id) {
        if (id) conflicts.add(id);
        const other = resolved.get(externalEmail) ?? byEmail.get(externalEmail);
        if (other) conflicts.add(other);
      }
      const providerId = roster[i].id?.trim();
      const identities = [email, externalEmail, providerId && 'id:' + providerId,
        external && !externalEmail && 'external:' + external];
      for (const identity of identities) {
        if (!identity) continue;
        const prior = owners.get(identity);
        if (prior !== undefined && prior !== i) {
          const other = resolved.get(emails[prior]);
          if (other) conflicts.add(other);
          if (id) conflicts.add(id);
        }
        owners.set(identity, i);
      }
      if (!id) continue;
      if (matches.has(id)) conflicts.add(id);
      else matches.set(id, roster[i]);
    }
  }
  return { matches, conflicts };
}

// Provider-only records have no member to establish tenant ownership. Keep
// them out of learner reports and show them only to an authorized operator
// in the deployment's provider org. A missing link can also mean ambiguity.
async function unlinkedAccounts(
  request: NextRequest, actorId: string, orgId: string, limit: number, offset: number,
) {
  if (!(await isSuperAdmin(actorId))) return respond({ error: 'Forbidden' }, 403);
  const programId = request.nextUrl.searchParams.get('programId')?.trim() || resolveCourseraProgramId(null);
  if (!programId || programId.length > 200) return respond({ error: 'Invalid program' }, 400);
  const roster = await readRoster(orgId, request);
  if (roster.coverage === 'unavailable') return respond({ error: 'Forbidden' }, 403);
  if (roster.coverage !== 'complete') return respond({ error: 'Unable to verify the complete roster' }, 502);
  const selected = new Map<string, string | null>();
  for (const row of roster.users) {
    const email = row.email?.trim().toLowerCase();
    if (email && Array.isArray(row.membershipProgramIds) && row.membershipProgramIds.includes(programId)) {
      selected.set(email, row.fullName?.trim() || null);
    }
  }
  const linked = await resolveUserIdsByCourseraEmails([...selected.keys()], { organizationId: orgId });
  const unresolved = [...selected].filter(([email]) => !linked.has(email)).sort(([a], [b]) => a.localeCompare(b));
  return respond({
    rows: unresolved.slice(offset, offset + limit).map(([email, fullName]) => ({ email, fullName })),
    total: unresolved.length, nextCursor: offset + limit < unresolved.length ? String(offset + limit) : null, programId,
  });
}

/** GET /api/admin/coursera/reconcile?limit=200&cursor=0 — scoped learner health.
 * Super-admins can request unlinked=1 with an optional Coursera programId.
 */
async function handle(request: NextRequest) {
  try {
    const actor = await getUser();
    if (!actor) return respond({ error: 'Unauthorized' }, 401);
    let orgId: string;
    try {
      orgId = await getActorOrganizationId(actor.id);
    } catch (error) {
      captureApiError(error, { route });
      return respond({ error: 'Forbidden' }, 403);
    }
    if (!(await isAdminInOrg(actor.id, orgId))) return respond({ error: 'Forbidden' }, 403);

    const params = request.nextUrl.searchParams;
    const limit = Number(params.get('limit') ?? 200);
    const offset = Number(params.get('cursor') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > pageSize ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 2_147_483_647) {
      return respond({ error: 'Invalid report page' }, 400);
    }
    if (params.get('unlinked') === '1') {
      return await unlinkedAccounts(request, actor.id, orgId, limit, offset);
    }
    const [total, members] = await loadMembers(orgId, limit, offset);
    const roster = await readRoster(orgId, request);
    const { matches, conflicts } = await matchRoster(orgId, roster.users, members);
    const inputs = members.map((user) => ({
      user: user.courseEnrollments.length === 0 && user._count.courseEnrollments > 0
        ? { ...user, enrolledProgram: null }
        : user,
      membership: matches.get(user.id) ?? null,
      identityConflict: conflicts.has(user.id),
      coverage: roster.coverage,
      evidenceTruncated: user.courseProgress.length > evidenceLimit || user.courseraCourseProgress.length > evidenceLimit,
    }));
    const candidates = inputs.flatMap((input) => {
      const programId = reportProgramId(input);
      return programId && input.membership ? [{ programId, userId: input.user.id, roster: input.membership }] : [];
    });
    const reports = await loadProgramMembershipEvidence(candidates, request.signal);
    const rows = inputs.map((input) => assessIntegrationHealth({
      ...input, reportEvidence: reports.get(input.user.id),
    })).sort((a, b) => priority[a.status] - priority[b.status] ||
      (a.fullName || a.email).localeCompare(b.fullName || b.email));

    const next = offset + rows.length;
    const report: IntegrationReport = {
      ranAt: new Date().toISOString(), coverage: roster.coverage, rows, total,
      nextCursor: next < total && rows.length > 0 ? String(next) : null,
      truncated: offset > 0 || next < total,
    };
    if (roster.coverage === 'failed') {
      const error = 'Coursera roster fetch failed';
      return respond(rows.length ? { ...report, error } : { error }, 502);
    }
    return respond(report);
  } catch (error) {
    captureApiError(error, { route });
    return respond({ error: 'Unable to check learner integrations' }, 500);
  }
}

export const GET = withApiGuc(handle);
