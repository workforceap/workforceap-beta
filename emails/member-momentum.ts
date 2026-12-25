/**
 * Member momentum / making-progress check-in template.
 *
 * Sent ONLY when a counselor/admin intentionally picks the positive check-in
 * in the HITL outreach workflow (or when an approved stall email is downgraded
 * because live activity verification found the learner is already progressing).
 * Never accuses the learner of stalling.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';
import { safeEmailHref } from '@/lib/email/safeEmailHref';
import { formatCounselorActionClause } from '@/lib/counselor/safeAttribution';

export function memberMomentumHtml(params: {
  firstName: string;
  dashboardUrl: string;
  counselorName?: string;
  programTitle?: string | null;
}): string {
  const { firstName, dashboardUrl, counselorName, programTitle } = params;
  const attribution = formatCounselorActionClause(counselorName);
  const progressLine = programTitle?.trim()
    ? `We see your steady progress in <strong>${escapeHtml(programTitle.trim())}</strong> &mdash; keep that momentum going.`
    : 'We see the progress you&rsquo;re making in your training &mdash; keep that momentum going.';
  const supportLine = attribution.isTeam
    ? `Whenever you&rsquo;re ready for your next milestone or want to talk through job-readiness next steps, reply to this email or message ${escapeHtml(attribution.label)}.`
    : `Whenever you&rsquo;re ready for your next milestone or want to talk through job-readiness next steps, reply to this email or send ${escapeHtml(attribution.label)} a message.`;

  return `
    <p>Hi ${escapeHtml(firstName)},</p>
    <p>${progressLine}</p>
    <p>No action needed &mdash; this is just a quick note to recognize the work you&rsquo;re putting in.</p>
    <p style="margin-top:1.25rem;">
      <a href="${escapeHtml(safeEmailHref(dashboardUrl))}" style="display:inline-block;padding:0.7rem 1.1rem;background:#231f20;color:#fff;text-decoration:none;border-radius:6px;font-size:0.95rem;font-weight:600;">Continue my training</a>
    </p>
    <p style="margin-top:1rem;font-size:0.85rem;color:#584144;">${supportLine}</p>
  `.trim();
}

export const memberMomentumSubject = 'Great momentum — keep it going';
