/**
 * MemberEvent names written by automated crons/staff outreach that must NEVER
 * count as learner-initiated activity (otherwise an automated nudge masks real
 * inactivity or resets last-active timestamps on counselor queues).
 *
 * Pure module (zero server/DB imports) so both Prisma/vitest and `node:test`
 * SQL-builder tests can import the single canonical list.
 */
export const SYSTEM_ONLY_MEMBER_EVENT_NAMES = [
  // Cron / platform mail and digests.
  'inactive_nudge_sent',
  'weekly_recap_generated',
  'course_accountability_sent',
  'certification_celebration_sent',
  'counselor_followup_needed',
  'application_reminder_sent',
  'APPLICATION_REMINDER_SENT',
  'course_kickoff_email_sent',
  // Staff actions recorded under the member's userId: a counselor nudging or
  // an admin approving something is the staff member acting, not the member.
  'application_approved',
  'application_denied',
  'counselor_nudge_sent',
  'counselor_bulk_followup_sent',
  'counselor_inbox_zero_follow_up_sent',
  'milestone_cascade_sent',
  'program_change_approved',
  'employer_intro_created',
  'message_sla_escalated',
  'counselor_inbox_zero_contacted',
  'counselor_inbox_zero_dismissed',
  'reminder_sent',
  'hitl_outreach_queued',
  'hitl_outreach_claimed',
  'hitl_outreach_approved_sent',
  'hitl_outreach_momentum_sent',
  'hitl_outreach_snoozed',
  'hitl_outreach_dismissed',
  'hitl_outreach_downgraded_momentum',
] as const;
