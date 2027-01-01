import { describe, expect, it } from 'vitest';
import { httpUrl, optionalHttpUrl } from '@/lib/validation/httpUrl';
import { mergeSupabaseAuthCookieWrite, SESSION_ONLY_MAX_AGE } from '@/lib/supabaseCookieOptions';
import { adminWeeklyRecapPeriodKey } from '@/lib/cron/adminWeeklyRecapClaim';
import { pickGradebookLearningHours, LEARNING_HOURS_NUMERIC_MAX } from '@/lib/coursera/learningHoursDaily';

describe('httpUrl', () => {
  it('accepts http(s) links and rejects javascript:', () => {
    expect(httpUrl().parse('https://jobs.example.com/role')).toBe('https://jobs.example.com/role');
    expect(httpUrl().safeParse('javascript:alert(1)').success).toBe(false);
    expect(optionalHttpUrl().safeParse('javascript:alert(1)').success).toBe(false);
    expect(optionalHttpUrl().parse('')).toBe('');
    expect(optionalHttpUrl().parse(null)).toBeNull();
  });
});

describe('mergeSupabaseAuthCookieWrite', () => {
  it('forces the 7-day maxAge even when the SDK sends 400 days', () => {
    const merged = mergeSupabaseAuthCookieWrite('token', { maxAge: 60 * 60 * 24 * 400, path: '/' });
    expect(merged.maxAge).toBe(SESSION_ONLY_MAX_AGE);
  });

  it('keeps cookie clears at maxAge 0', () => {
    expect(mergeSupabaseAuthCookieWrite('', { maxAge: 400 }).maxAge).toBe(0);
    expect(mergeSupabaseAuthCookieWrite('token', { maxAge: 0 }).maxAge).toBe(0);
  });

  it('omits maxAge for session-only writes', () => {
    const merged = mergeSupabaseAuthCookieWrite('token', { maxAge: 400 }, true);
    expect(merged.maxAge).toBeUndefined();
  });
});

describe('adminWeeklyRecapPeriodKey', () => {
  it('keys a Friday afternoon CT run to that Friday', () => {
    expect(adminWeeklyRecapPeriodKey(new Date('2026-12-25T22:00:00.000Z'))).toBe('2026-12-25');
  });
});

describe('pickGradebookLearningHours range', () => {
  it('skips values that do not fit numeric(8,2)', () => {
    expect(pickGradebookLearningHours({ totalLearningHours: 1_000_000 })).toBeNull();
    expect(pickGradebookLearningHours({ totalLearningHours: LEARNING_HOURS_NUMERIC_MAX })).toBe(LEARNING_HOURS_NUMERIC_MAX);
  });
});
