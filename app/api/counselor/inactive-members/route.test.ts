import test from 'node:test';
import assert from 'node:assert/strict';

import { buildInactiveMembersQuery } from './_inactiveMembersQuery';
import { SYSTEM_ONLY_MEMBER_EVENT_NAMES } from '@/lib/member/systemMemberEvents';

test('inactive members query computes last_active_at via LATERAL GREATEST across login, events (excluding system events), and Coursera training', () => {
  const cutoffDate = new Date('2026-05-23T00:00:00.000Z');
  const query = buildInactiveMembersQuery('org-1', null, cutoffDate);
  const sql = query.sql.replace(/\s+/g, ' ').trim();

  assert.match(sql, /CROSS JOIN LATERAL \(\s*SELECT GREATEST\(/);
  assert.match(sql, /u\.last_login_at/);
  assert.match(sql, /u\.assessment_completed_at/);
  assert.match(sql, /me\.metadata->>'adminOverride' IS DISTINCT FROM 'true'/);
  assert.match(sql, /SELECT MAX\(me\.created_at\) FROM member_events me WHERE me\.user_id = u\.id AND me\.event_name NOT IN \(/);
  assert.match(sql, /SELECT MAX\(at\.created_at\) FROM ai_tool_results at WHERE at\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(cp\.last_activity_at\) FROM course_progress cp WHERE cp\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(cp\.completed_at\) FROM course_progress cp WHERE cp\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(ccp\.last_activity_time\) FROM coursera_course_progress ccp WHERE ccp\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(ccp\.completion_time\) FROM coursera_course_progress ccp WHERE ccp\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(cbp\.last_activity_time\) FROM coursera_badge_progress cbp WHERE cbp\.user_id = u\.id/);
  assert.match(sql, /SELECT MAX\(m\.created_at\) FROM messages m JOIN message_threads mt ON mt\.id = m\.thread_id WHERE mt\.member_id = u\.id AND m\.author_id = u\.id/);
  assert.match(
    sql,
    /AND \(\(activity\.last_active_at IS NULL AND u\.created_at < \?\) OR activity\.last_active_at < \?\)/,
  );
  assert.match(sql, /ORDER BY activity\.last_active_at ASC NULLS FIRST/);
  assert.deepEqual(query.values, [...SYSTEM_ONLY_MEMBER_EVENT_NAMES, 'org-1', cutoffDate, cutoffDate]);
});

test('inactive members query scopes counselor assignments when counselorId is provided', () => {
  const cutoffDate = new Date('2026-05-23T00:00:00.000Z');
  const query = buildInactiveMembersQuery('org-1', 'counselor-42', cutoffDate);
  const sql = query.sql.replace(/\s+/g, ' ').trim();

  assert.match(sql, /ca\.counselor_id = \?/);
  assert.deepEqual(query.values, [...SYSTEM_ONLY_MEMBER_EVENT_NAMES, 'org-1', 'counselor-42', cutoffDate, cutoffDate]);
});
