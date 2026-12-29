/**
 * Weekly referral outcomes digest for referral partners.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';

export function partnerWeeklyDigestHtml(params: {
  partnerName: string;
  weekLabel: string;
  stageLines: string[];
  successLines: string[];
  includeCertifications?: boolean;
  includePlacements?: boolean;
}): string {
  const stages = params.stageLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  const wantCerts = params.includeCertifications !== false;
  const wantPlacements = params.includePlacements !== false;
  let emptySuccesses = '';
  if (wantCerts && wantPlacements) {
    emptySuccesses = '<p><strong>This week:</strong> no new certifications or placements logged for your referrals.</p>';
  } else if (wantCerts) {
    emptySuccesses = '<p><strong>This week:</strong> no new certifications logged for your referrals.</p>';
  } else if (wantPlacements) {
    emptySuccesses = '<p><strong>This week:</strong> no new placements logged for your referrals.</p>';
  }
  const successes =
    params.successLines.length > 0
      ? `<p><strong>This week:</strong></p><ul>${params.successLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`
      : emptySuccesses;

  return `
    <p>Hi ${escapeHtml(params.partnerName)} team,</p>
    <p>Here is your weekly snapshot for ${escapeHtml(params.weekLabel)}.</p>
    <p><strong>Your referrals by stage:</strong></p>
    <ul>${stages}</ul>${successes ? `\n    ${successes}` : ''}
    <p>Log in to the partner portal anytime for full detail on each referred member.</p>
  `.trim();
}
