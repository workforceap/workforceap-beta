// @vitest-environment node
/**
 * GET /api/admin/email-crons/[id]/template-preview interpolates fixture copy
 * for known cron ids. Unsigned is 401. Non-admin is 403 before preview.
 * Unknown ids 404. The preview HTML uses branded layout + fixture names.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  brandedEmailLayout: vi.fn(),
  weeklyRecapHtml: vi.fn(),
  inactiveNudgeHtml: vi.fn(),
  applicantFollowupHtml: vi.fn(),
  adminWeeklyRecapHtml: vi.fn(),
  partnerWeeklyDigestHtml: vi.fn(),
  courseCompletedHtml: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

// The route is wrapped in withApiGuc; scripts/verify-high-risk-tenant-routes.cjs requires that wrapper.
vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
}));

vi.mock('@/lib/email/template', () => ({
  brandedEmailLayout: h.brandedEmailLayout,
}));

vi.mock('@/emails/weekly-recap', () => ({
  weeklyRecapHtml: h.weeklyRecapHtml,
}));

vi.mock('@/emails/inactive-nudge', () => ({
  inactiveNudgeHtml: h.inactiveNudgeHtml,
}));

vi.mock('@/emails/applicant-followup', () => ({
  applicantFollowupHtml: h.applicantFollowupHtml,
}));

vi.mock('@/emails/admin-weekly-recap', () => ({
  adminWeeklyRecapHtml: h.adminWeeklyRecapHtml,
}));

vi.mock('@/emails/partner-weekly-digest', () => ({
  partnerWeeklyDigestHtml: h.partnerWeeklyDigestHtml,
}));

vi.mock('@/emails/course-completed', () => ({
  courseCompletedHtml: h.courseCompletedHtml,
}));

const { GET } = await import('@/app/api/admin/email-crons/[id]/template-preview/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';

function getRequest(id: string) {
  return new Request(`http://localhost/api/admin/email-crons/${id}/template-preview`);
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe('GET /api/admin/email-crons/[id]/template-preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.brandedEmailLayout.mockImplementation(
      ({ title, bodyHtml, ctaUrl }: { title: string; bodyHtml: string; ctaUrl: string }) =>
        `<layout title="${title}" cta="${ctaUrl}">${bodyHtml}</layout>`,
    );
    h.weeklyRecapHtml.mockReturnValue('<p>weekly-body</p>');
    h.inactiveNudgeHtml.mockReturnValue('<p>nudge-body</p>');
    h.applicantFollowupHtml.mockReturnValue('<p>followup-body</p>');
    h.adminWeeklyRecapHtml.mockReturnValue('<p>admin-recap-body</p>');
    h.partnerWeeklyDigestHtml.mockReturnValue('<p>partner-digest-body</p>');
    h.courseCompletedHtml.mockReturnValue('<p>course-body</p>');
  });

  it('returns 401 before preview when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest('weekly-recap') as never, params('weekly-recap'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.weeklyRecapHtml).not.toHaveBeenCalled();
  });

  it('returns 403 before preview when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden'));
    const res = await GET(getRequest('weekly-recap') as never, params('weekly-recap'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.requireAdmin).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.weeklyRecapHtml).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown cron id without interpolating a template', async () => {
    const res = await GET(getRequest('not-a-cron') as never, params('not-a-cron'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Unknown cron id' });
    expect(h.weeklyRecapHtml).not.toHaveBeenCalled();
    expect(h.brandedEmailLayout).not.toHaveBeenCalled();
  });

  it('returns fixture weekly-recap HTML for an admin', async () => {
    const res = await GET(getRequest('weekly-recap') as never, params('weekly-recap'));
    expect(res.status).toBe(200);
    expect(h.weeklyRecapHtml).toHaveBeenCalledWith({
      firstName: 'Alex',
      recapSummary: 'You completed 2 lessons this week. Your next step is Module 3: Networking Fundamentals. Keep it up!',
    });
    expect(h.brandedEmailLayout).toHaveBeenCalledWith({
      title: 'Your Weekly Recap',
      bodyHtml: '<p>weekly-body</p>',
      ctaText: 'View Dashboard',
      ctaUrl: '/dashboard',
    });
    expect(await res.json()).toEqual({
      cronId: 'weekly-recap',
      cronName: 'Weekly Recap Email',
      subject: 'Your WorkforceAP Weekly Recap',
      html: '<layout title="Your Weekly Recap" cta="/dashboard"><p>weekly-body</p></layout>',
    });
  });

  it('returns fixture inactive-nudge HTML keyed by firstName Jordan', async () => {
    const res = await GET(getRequest('inactive-nudge') as never, params('inactive-nudge'));
    expect(res.status).toBe(200);
    expect(h.inactiveNudgeHtml).toHaveBeenCalledWith({ firstName: 'Jordan' });
    const body = await res.json();
    expect(body.cronId).toBe('inactive-nudge');
    expect(body.html).toContain('nudge-body');
    expect(body.html).toContain('/dashboard');
  });

  it('returns 500 when the template builder throws', async () => {
    h.weeklyRecapHtml.mockImplementation(() => {
      throw new Error('template boom');
    });
    const res = await GET(getRequest('weekly-recap') as never, params('weekly-recap'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
