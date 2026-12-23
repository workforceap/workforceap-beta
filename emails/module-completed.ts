/**
 * Module completion email body HTML (Coursera-style "you finished a module").
 */

import { escapeHtml } from '@/lib/email/escapeHtml';

export function moduleCompletedHtml(params: {
  firstName: string;
  courseName: string;
  moduleName: string;
  completedModules: number;
  totalModules: number;
  nextModuleName?: string | null;
}): string {
  const { firstName, courseName, moduleName, completedModules, totalModules } = params;
  const next = params.nextModuleName?.trim();
  const nextLine = next ? `\n    <p>Up next: <strong>${escapeHtml(next)}</strong></p>` : '';
  return `
    <p>Nice work, ${escapeHtml(firstName)}!</p>
    <p>You've finished <strong>${escapeHtml(moduleName)}</strong> in <strong>${escapeHtml(courseName)}</strong>.</p>
    <p>${escapeHtml(String(completedModules))} of ${escapeHtml(String(totalModules))} modules complete.</p>${nextLine}
  `.trim();
}
