import { Prisma } from '@prisma/client';
import { memberOnlyRoleSql } from '@/lib/admin/memberOnlyWhere';

export function buildInactiveMembersQuery(orgId: string | null, counselorId: string | null, cutoffDate: Date) {
  const assignmentScope = counselorId
    ? Prisma.sql`
      AND EXISTS (
        SELECT 1
        FROM counselor_assignments ca
        WHERE ca.member_id = u.id
          AND ca.active = true
          AND ca.counselor_id = ${counselorId}
      )
    `
    : Prisma.empty;

  return Prisma.sql`
    SELECT
      u.id,
      u.email,
      u.created_at as joined_at,
      p.profile_phone,
      activity.last_active_at
    FROM users u
    LEFT JOIN profiles p ON p.user_id = u.id
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        u.last_login_at,
        (SELECT MAX(me.created_at) FROM member_events me WHERE me.user_id = u.id),
        (SELECT MAX(cp.last_activity_at) FROM course_progress cp WHERE cp.user_id = u.id),
        (SELECT MAX(cp.completed_at) FROM course_progress cp WHERE cp.user_id = u.id),
        (SELECT MAX(ccp.last_activity_time) FROM coursera_course_progress ccp WHERE ccp.user_id = u.id),
        (SELECT MAX(ccp.completion_time) FROM coursera_course_progress ccp WHERE ccp.user_id = u.id)
      ) AS last_active_at
    ) activity
    WHERE ${memberOnlyRoleSql('u')}
    AND u.organization_id = ${orgId}
    ${assignmentScope}
    AND ((activity.last_active_at IS NULL AND u.created_at < ${cutoffDate}) OR activity.last_active_at < ${cutoffDate})
    ORDER BY activity.last_active_at ASC NULLS FIRST
  `;
}
