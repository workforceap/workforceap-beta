import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isSuperAdmin } from '@/lib/auth/roles';
import { autoHealUnmatchedXapiEvents } from '@/lib/xapi/reprocess';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { getActorOrganizationId } from '@/lib/tenant/organization';

async function _POST() {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!(await isAdmin(user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Org admins heal (and see details for) their own tenant only; the
    // global pass is reserved for super admins and the cron.
    let organizationId: string | null = null;
    if (!(await isSuperAdmin(user.id))) {
      try {
        organizationId = await getActorOrganizationId(user.id);
      } catch {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      if (!organizationId) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
    }

    try {
      const result = organizationId
        ? await autoHealUnmatchedXapiEvents(200, { organizationId })
        : await autoHealUnmatchedXapiEvents(200);
      void auditLog({ actorUserId: user.id, action: 'admin_coursera_auto_heal', targetType: 'User', targetId: user.id, metadata: { scope: organizationId ? 'organization' : 'global' } }).catch(() => {});
      logAuditEvent({ user: { id: user.id, role: 'admin' }, verb: 'created', object: { type: 'CourseraAutoHeal', id: user.id }, result: { success: true } }).catch(() => {});
      return NextResponse.json({ ok: true, result });
    } catch (error) {
      console.error('[admin/coursera/auto-heal] heal failed:', error);
      return NextResponse.json({ error: 'Unable to auto-heal unmatched xAPI events.' }, { status: 500 });
    }
  } catch (error) {
    console.error('/admin/coursera/auto-heal:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

async function _GET() {
  return NextResponse.json(
    { error: 'Use POST to trigger auto-heal' },
    { status: 405 },
  );
}

export const POST = withApiGuc(_POST);
export const GET = withApiGuc(_GET);
