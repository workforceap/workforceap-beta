/**
 * Member come-back nudge — red tier, day 7+.
 * Counselor-voiced; deep link to next-best action.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';
import { safeEmailHref } from '@/lib/email/safeEmailHref';
import { formatCounselorActionClause } from '@/lib/counselor/safeAttribution';

export function memberComeBackHtml(params: {
  firstName: string;
  counselorName: string;
  nextBestActionUrl: string;
  nextBestActionLabel?: string;
}): string {
  const {
    firstName,
    counselorName,
    nextBestActionUrl,
    nextBestActionLabel = 'Take the next step',
  } = params;
  const attribution = formatCounselorActionClause(counselorName);
  const openingLead = attribution.isTeam
    ? 'Our WorkforceAP counselor team has a quick question for you.'
    : `${escapeHtml(attribution.label)} has a question for you.`;
  const replyLine = `If something has changed (job, schedule, transportation, family), reply to this email and ${escapeHtml(attribution.label)} will work it out with you.`;
  return `
    <p>Hi ${escapeHtml(firstName)},</p>
    <p>${openingLead} It&rsquo;s been about a week since we saw activity on your account, and the team noticed.</p>
    <p>Nothing&rsquo;s wrong &mdash; we just want to make sure your training plan still fits your week. The fastest way to get back on track is to knock out the next step on your plan:</p>
    <p style="margin-top:1.25rem;">
      <a href="${escapeHtml(safeEmailHref(nextBestActionUrl))}" style="display:inline-block;padding:0.7rem 1.1rem;background:#231f20;color:#fff;text-decoration:none;border-radius:6px;font-size:0.95rem;font-weight:600;">${escapeHtml(nextBestActionLabel)}</a>
    </p>
    <p style="margin-top:1rem;">${replyLine}</p>
  `.trim();
}

export function memberComeBackSubject(counselorName: string): string {
  const attribution = formatCounselorActionClause(counselorName);
  return attribution.isTeam
    ? 'Your WorkforceAP counselor team has a quick question for you'
    : `${attribution.label} has a question for you`;
}
