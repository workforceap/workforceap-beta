/**
 * Partner (school administrator) alert when a referred student completes apply signup.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';
import { safeEmailHref } from '@/lib/email/safeEmailHref';

export function schoolEnrollmentPartnerAckHtml(params: {
  partnerName: string;
  studentName: string;
  /** Null when the partner's tier does not include member contact details. */
  studentEmail: string | null;
  programInterest: string;
  gradeLevel?: string | null;
  partnerPortalUrl: string;
}): string {
  const emailLine = params.studentEmail?.trim()
    ? `<li><strong>Email:</strong> ${escapeHtml(params.studentEmail.trim())}</li>`
    : '';
  const gradeLine = params.gradeLevel?.trim()
    ? `<li><strong>Grade:</strong> ${escapeHtml(params.gradeLevel.trim())}</li>`
    : '';
  return `
    <p>Hello,</p>
    <p>A new student from <strong>${escapeHtml(params.partnerName)}</strong> just completed a WorkforceAP enrollment application.</p>
    <ul>
      <li><strong>Student:</strong> ${escapeHtml(params.studentName)}</li>
      ${emailLine}
      <li><strong>Program interest:</strong> ${escapeHtml(params.programInterest)}</li>
      ${gradeLine}
    </ul>
    <p>Our team enrolls the student into their chosen program by hand and emails you when it&rsquo;s done. You can track referred students and milestones in the partner portal.</p>
    <p><a href="${escapeHtml(safeEmailHref(params.partnerPortalUrl))}">Open partner portal</a></p>
    <p>Questions? Email <a href="mailto:info@workforceap.org">info@workforceap.org</a>.</p>
  `.trim();
}
