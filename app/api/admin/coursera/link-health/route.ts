import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isSuperAdmin } from '@/lib/auth/roles';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { auditCourseraLinkHealth } from '@/lib/coursera/linkHealth';
import { getActorOrganizationId } from '@/lib/tenant/organization';

export const runtime = 'nodejs';

/**
 * GET /api/admin/coursera/link-health
 *
 * Coursera → portal link coverage: identity mappings, linked vs orphan
 * course/badge progress, unmatched xAPI events, and healable orphan counts.
 * Org admins see their own tenant only; super admins see global totals.
 */
export const GET = withApiGuc(async () => {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!(await isAdmin(user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (await isSuperAdmin(user.id)) {
      const health = await auditCourseraLinkHealth();
      return NextResponse.json({ ok: true, health });
    }

    let organizationId: string;
    try {
      organizationId = await getActorOrganizationId(user.id);
    } catch {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (!organizationId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const health = await auditCourseraLinkHealth({ organizationId });
    return NextResponse.json({ ok: true, health });
  } catch (error) {
    console.error('/api/admin/coursera/link-health error:', error);
    return NextResponse.json({ error: 'Unable to load Coursera link health.' }, { status: 500 });
  }
});
