/**
 * Admin alert for applications that recently passed 3 days without review.
 * The count covers submissions 3 to 6 days old (the day-3 chase window), not
 * the whole queue; the weekly aging email reports that.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';

export function adminPendingApplicantsHtml(params: { pendingCount: number }): string {
  const pendingCount = Math.max(0, Math.floor(Number(params.pendingCount) || 0));
  return `
    <p>You have <strong>${escapeHtml(String(pendingCount))} pending application${pendingCount === 1 ? '' : 's'}</strong> submitted 3 to 6 days ago and still waiting for review. Older applications are counted in the weekly aging email.</p>
    <p>Applicants receive a follow-up email at the 3-day mark letting them know their application is being reviewed. Timely review helps keep applicants engaged.</p>
    <p>Click below to review pending applications in the admin dashboard.</p>
  `.trim();
}
