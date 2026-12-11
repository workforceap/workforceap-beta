import { prisma } from '@/lib/db/prisma';
import { getResend } from '@/lib/email';
import { escapeHtml } from '@/lib/email/escapeHtml';
import { sendBrandedEmailOrThrowOnSkip } from '@/lib/email/send';

export type MentorAdminAction = 'approve' | 'deactivate' | 'activate';

const MENTOR_ADMIN_ACTIONS: readonly MentorAdminAction[] = ['approve', 'deactivate', 'activate'];

function isMentorAdminAction(value: unknown): value is MentorAdminAction {
  return typeof value === 'string' && (MENTOR_ADMIN_ACTIONS as readonly string[]).includes(value);
}

export type MentorStatusUpdateOptions = {
  /**
   * The acting admin's organization. When set, the mentor is only found and
   * written if its user belongs to this org, so an Org A admin cannot approve
   * an Org B mentor by UUID. `null`/omitted means platform scope (super-admin).
   */
  organizationId?: string | null;
};

/**
 * Shared mentor approve / activate / deactivate logic for admin API and server actions.
 */
export async function runMentorStatusUpdate(
  mentorId: string,
  action: MentorAdminAction,
  options: MentorStatusUpdateOptions = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Callers pass a request body value; unknown actions never reach the database.
  if (!isMentorAdminAction(action)) return { ok: false, error: 'Invalid action' };

  const where = {
    id: mentorId,
    ...(options.organizationId ? { user: { organizationId: options.organizationId } } : {}),
  };

  const mentor = await prisma.mentor.findFirst({
    where,
    include: { user: { select: { email: true } } },
  });
  if (!mentor) return { ok: false, error: 'Not found' };

  const data =
    action === 'approve'
      ? { isActive: true, approvedAt: new Date() }
      : { isActive: action === 'activate' };

  // Tenant-scoped write: the mail below goes out only if this write matched.
  const updated = await prisma.mentor.updateMany({ where, data });
  if (updated.count !== 1) return { ok: false, error: 'Not found' };

  if (action === 'approve') {
    const resend = getResend();
    if (resend) {
      await sendBrandedEmailOrThrowOnSkip(resend, {
        from: process.env.EMAIL_FROM || 'noreply@workforceap.org',
        to: mentor.user.email,
        subject: 'WorkforceAP — You are approved as a mentor',
        html: `<p>Hi ${escapeHtml(mentor.fullName)},</p><p>You are approved as a WorkforceAP mentor. Thank you for volunteering your expertise.</p><p>Open your mentor dashboard: <a href="${process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org'}/dashboard/mentor">Mentor Portal</a></p>`,
      });
    }
  }

  return { ok: true };
}
