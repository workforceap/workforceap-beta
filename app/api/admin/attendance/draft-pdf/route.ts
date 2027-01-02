import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { isAdmin } from '@/lib/auth/roles';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { programDisplayTitle } from '@/lib/content/programTitle';
import { handleAdminDraftPdf } from '@/lib/attendance/admin-draft';
import { ATTENDANCE_COURSERA_READINGS_CAP } from '@/lib/db/scanCaps';

export const dynamic = 'force-dynamic';

/**
 * Admin-only, organization-scoped draft attendance PDF returned inline.
 * Read-only: one enrollment read, one read of the member's nightly Coursera readings for the
 * period, no database write, no storage write.
 * An admin role in the actor's own organization maps to `attendance:admin`.
 */
async function _POST(request: Request) {
  const result = await handleAdminDraftPdf('POST', await request.text(), {
    getUserId: async () => (await getUser())?.id ?? null,
    resolveAdminActor: async (userId) => {
      if (!(await isAdmin(userId))) return null;
      let organizationId: string;
      try { organizationId = await getActorOrganizationId(userId); } catch { return null; }
      return { userId, organizationId, permissions: ['attendance:admin'] };
    },
    loadEnrollment: (organizationId, enrollmentId) => withTenantScope(organizationId, async (db) => {
      const row = await db.courseEnrollment.findFirst({
        where: { id: enrollmentId, organizationId },
        select: { id: true, userId: true, programSlug: true, user: { select: { fullName: true, email: true, phone: true, deletedAt: true, organizationId: true } } },
      });
      if (!row || row.user.organizationId !== organizationId) return null;
      // Cumulative stored progress only. It is never turned into daily attendance.
      const progress = await db.courseraCourseProgress.findMany({
        where: { organizationId, userId: row.userId, programSlug: row.programSlug, isRemovedFromProgram: false },
        select: { isCompleted: true, overallProgress: true, learningHours: true },
      });
      const coursera = progress.length === 0 ? null : {
        coursesCompleted: progress.filter(course => course.isCompleted).length,
        coursesTotal: null,
        overallProgress: null,
        learningHours: progress.reduce((sum, course) => sum + Number(course.learningHours), 0),
      };
      return {
        scope: { organizationId, memberId: row.userId, enrollmentId: row.id },
        active: !row.user.deletedAt,
        profile: { name: row.user.fullName, email: row.user.email, phone: row.user.phone },
        // Only stored fields; everything else stays blank, never inferred.
        enrollment: { program: programDisplayTitle(row.programSlug), programSlug: row.programSlug, twistId: null, counselor: null, abbreviation: null, pathway: null, classStart: null, classEnd: null },
        coursera,
        startMonth: null,
        configuredInstructorId: null,
        sourceMappings: [],
      };
    }),
    loadCourseraReadings: (organizationId, memberId, fromDate, toDate) => withTenantScope(organizationId, async (db) => {
      const rows = await db.courseraLearningHoursSnapshot.findMany({
        where: { organizationId, userId: memberId, snapshotDate: { gte: new Date(`${fromDate}T00:00:00Z`), lte: new Date(`${toDate}T00:00:00Z`) } },
        select: { courseraCourseId: true, snapshotDate: true, learningHours: true },
        orderBy: [{ snapshotDate: 'asc' }, { courseraCourseId: 'asc' }],
        take: ATTENDANCE_COURSERA_READINGS_CAP,
      });
      // A cut-off read would print a short sheet; refuse it instead.
      if (rows.length >= ATTENDANCE_COURSERA_READINGS_CAP) throw new Error('TIMESHEET_READINGS_TRUNCATED');
      return rows.map((row) => ({
        courseraCourseId: row.courseraCourseId,
        snapshotDate: row.snapshotDate.toISOString().slice(0, 10),
        learningHours: Number(row.learningHours),
      }));
    }),
  });
  const headers = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (result.status === 200 && 'pdf' in result) {
    return new NextResponse(Buffer.from(result.pdf), { status: 200, headers: result.headers });
  }
  return NextResponse.json('body' in result ? result.body : { error: 'ERROR' }, { status: result.status, headers });
}
export const POST = withApiGuc(_POST);
