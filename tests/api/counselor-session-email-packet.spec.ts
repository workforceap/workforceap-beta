import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The in-office session packet email links the member to where the session's
 * results are saved: their AI tool history ("My AI results"), the page the
 * dashboard's in-office session card opened. It used to link the member home,
 * which does not list the session's results.
 */

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: (request: Request) => Promise<Response>) => handler,
}));
vi.mock('@/lib/auth/server', () => ({ getUser: vi.fn(async () => ({ id: 'counselor-1' })) }));
vi.mock('@/lib/auth/actAsSubject', () => ({
  resolveActOnBehalf: vi.fn(async () => ({
    ok: true,
    isOnBehalf: true,
    actorName: 'Jordan Counselor',
  })),
}));
vi.mock('@/lib/tenant/organization', () => ({ getSubjectOrganizationId: vi.fn(async () => 'org-1') }));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => unknown) =>
    fn({
      user: {
        findFirst: vi.fn(async () => ({ id: MEMBER_ID, fullName: 'Sam Member', email: 'sam@example.com' })),
      },
    }),
  ),
}));

const tx = {
  memberEvent: {
    findMany: vi.fn(async () => [{ entityId: 'result-1', createdAt: new Date('2026-09-20T15:00:00.000Z') }]),
  },
  aIToolResult: {
    findMany: vi.fn(async () => [
      {
        id: 'result-1',
        toolType: 'linkedin_about',
        inputSummary: 'IT support',
        output: 'I help teams keep their computers running.',
        createdAt: new Date('2026-09-20T15:00:00.000Z'),
      },
    ]),
  },
};
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : arg,
    ),
    readinessChecklist: { upsert: vi.fn() },
  },
}));
vi.mock('@/lib/email', () => ({ getResend: vi.fn(() => ({})) }));
vi.mock('@/lib/email/send', () => ({ sendBrandedEmailOrThrowOnSkip: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

import { POST } from '@/app/api/counselor/sessions/email-packet/route';
import { SESSION_PACKET_PORTAL_PATH, sessionPacketHtml } from '@/emails/session-packet';
import { sendBrandedEmailOrThrowOnSkip } from '@/lib/email/send';
import { resolveActOnBehalf } from '@/lib/auth/actAsSubject';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';

function request(): Request {
  return new Request('http://localhost/api/counselor/sessions/email-packet', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: MEMBER_ID, sessionId: SESSION_ID }),
  });
}

describe('session packet portal link', () => {
  beforeEach(() => {
    vi.mocked(sendBrandedEmailOrThrowOnSkip).mockClear();
    vi.mocked(auditLog).mockClear();
    vi.mocked(logAuditEvent).mockClear();
    tx.aIToolResult.findMany.mockResolvedValue([
      {
        id: 'result-1',
        toolType: 'linkedin_about',
        inputSummary: 'IT support',
        output: 'I help teams keep their computers running.',
        createdAt: new Date('2026-09-20T15:00:00.000Z'),
      },
    ]);
  });

  it('points at the AI tool history page', () => {
    expect(SESSION_PACKET_PORTAL_PATH).toBe('/dashboard/ai-tools/history');
  });

  it('names the page the link opens', () => {
    const html = sessionPacketHtml({
      firstName: 'Sam',
      counselorName: 'Jordan Counselor',
      sessionDate: 'Sunday, September 20, 2026',
      sections: [],
      portalUrl: `https://www.workforceap.org${SESSION_PACKET_PORTAL_PATH}`,
    });
    expect(html).toContain('open My AI results');
    expect(html).toContain('href="https://www.workforceap.org/dashboard/ai-tools/history"');
  });

  it('escapes member, counselor and packet fields so resume text cannot break the email', () => {
    const html = sessionPacketHtml({
      firstName: '<b>Sam</b>',
      counselorName: '<img src=x onerror=alert(1)>',
      sessionDate: '<script>alert(1)</script>',
      portalUrl: 'https://example.org/dashboard/ai-tools/history" onclick="alert(1)',
      sections: [
        {
          title: '<h1>Resume</h1>',
          contextLine: 'Tailored to: <script>steal()</script>',
          body: '<img src=x onerror=alert(1)>Summary',
        },
        {
          title: 'Interview questions',
          body: '',
          asList: {
            items: [{ heading: '<iframe src=evil>', tip: '<b>tip</b>', exampleAnswer: '<script>x</script>' }],
          },
        },
      ],
    });
    expect(html).toContain('Hi &lt;b&gt;Sam&lt;/b&gt;,');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;h1&gt;Resume&lt;/h1&gt;');
    expect(html).toContain('&lt;iframe src=evil&gt;');
    expect(html).toContain('href="https://example.org/dashboard/ai-tools/history%22%20onclick=%22alert(1)"');
    expect(html).not.toContain('onclick="');
    expect(html).not.toContain('<b>Sam</b>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<iframe src=evil>');
  });

  it('sends the member to their AI tool history, not the member home', async () => {
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(sendBrandedEmailOrThrowOnSkip).toHaveBeenCalledTimes(1);

    const [, message] = vi.mocked(sendBrandedEmailOrThrowOnSkip).mock.calls[0]!;
    const html = (message as { html: string }).html;
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
    const portalLinks = hrefs.filter((href) => href.includes('/dashboard'));

    // Body link and the branded CTA button both open the history page.
    expect(portalLinks.length).toBeGreaterThanOrEqual(2);
    for (const href of portalLinks) {
      expect(new URL(href).pathname).toBe('/dashboard/ai-tools/history');
    }
    expect(html).toContain('See what we built');
  });

  it('normalizes non-WinAnsi characters in AI output without crashing PDF generation and logs audit events', async () => {
    tx.aIToolResult.findMany.mockResolvedValueOnce([
      {
        id: 'result-1',
        toolType: 'linkedin_about',
        inputSummary: 'IT support → Cloud ✓',
        output: '● Tabbed\tprogress: 65% → 80% ✓ 🚀',
        createdAt: new Date('2026-09-20T15:00:00.000Z'),
      },
    ]);

    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(sendBrandedEmailOrThrowOnSkip).toHaveBeenCalledTimes(1);

    const [, message] = vi.mocked(sendBrandedEmailOrThrowOnSkip).mock.calls[0]!;
    const attachments = (message as { attachments: { filename: string; content: Buffer }[] }).attachments;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]!.content.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    expect(auditLog).toHaveBeenCalledWith({
      actorUserId: 'counselor-1',
      action: 'counselor_session_packet_emailed',
      targetType: 'User',
      targetId: MEMBER_ID,
      metadata: { sectionCount: 1 },
    });
    expect(logAuditEvent).toHaveBeenCalledWith({
      user: { id: 'counselor-1', role: 'counselor' },
      verb: 'created',
      object: { type: 'CounselorSessionEmailPacket', id: MEMBER_ID },
      result: { success: true },
    });
  });

  it('logs the resolved actor role when an admin sends a session packet on behalf of a member', async () => {
    vi.mocked(resolveActOnBehalf).mockResolvedValueOnce({
      ok: true,
      subjectUserId: MEMBER_ID,
      isOnBehalf: true,
      actorUserId: 'counselor-1',
      actorName: 'Taylor Admin',
      actorRole: 'admin',
    });

    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith({
      user: { id: 'counselor-1', role: 'admin' },
      verb: 'created',
      object: { type: 'CounselorSessionEmailPacket', id: MEMBER_ID },
      result: { success: true },
    });
  });
});
