/**
 * MemberEvent names written by automated crons/staff outreach that must NEVER
 * count as learner-initiated activity (otherwise an automated nudge masks real
 * inactivity or resets last-active timestamps on counselor queues).
 *
 * Pure module (zero server/DB imports) so both Prisma/vitest and `node:test`
 * SQL-builder tests can import the single canonical list.
 */
export const SYSTEM_ONLY_MEMBER_EVENT_NAMES = [
  'inactive_nudge_sent',
  'course_accountability_sent',
  'counselor_followup_needed',
  'counselor_nudge_sent',
  'reminder_sent',
  'application_reminder_sent',
  'hitl_outreach_queued',
  'hitl_outreach_approved_sent',
  'hitl_outreach_momentum_sent',
  'hitl_outreach_snoozed',
  'hitl_outreach_dismissed',
  'hitl_outreach_downgraded_momentum',
] as const;
