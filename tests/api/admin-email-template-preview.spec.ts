// @vitest-environment node
/**
 * #2939: POST /api/admin/email-templates/[id]/preview renders caller-supplied
 * `variables` into the template HTML. Values must be HTML-escaped and keys
 * must not be compiled into a RegExp.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), requireAdmin: vi.fn(), findUnique: vi.fn() }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: { $transaction: async (run: (tx: unknown) => unknown) => run({ emailTemplate: { findUnique: mocks.findUnique } }) },
}));

import { POST } from '@/app/api/admin/email-templates/[id]/preview/route';

const template = {
  id: 'template-a',
  key: 'welcome-member',
  name: 'Welcome',
  subject: 'Welcome {firstName}',
  body: '<p>Hi <strong>{firstName}</strong>, welcome to {programName}.</p>',
  variables: ['firstName', 'programName'],
};

const call = (body?: unknown, id = template.id) =>
  POST(
    new NextRequest(`https://www.workforceap.org/api/admin/email-templates/${id}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1', email: 'admin@workforceap.org' });
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.findUnique.mockResolvedValue(template);
});

describe('POST /api/admin/email-templates/[id]/preview', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await call({});
    expect(res.status).toBe(401);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 for a signed-in non-admin', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await call({});
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown template', async () => {
    mocks.findUnique.mockResolvedValue(null);
    const res = await call({}, 'missing');
    expect(res.status).toBe(404);
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: 'missing' } });
  });

  it('renders default sample data when no variables are sent', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.subject).toBe('Welcome Maria');
    expect(json.html).toContain('<strong>Maria</strong>');
  });

  it('HTML-escapes script and event-handler payloads in variables', async () => {
    const res = await call({
      variables: { firstName: '<script>alert(1)</script>', programName: '<img src=x onerror=alert(1)>' },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.html).toContain('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>');
    expect(json.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(json.html).not.toContain('<script>alert(1)</script>');
    expect(json.html).not.toContain('<img src=x onerror=alert(1)>');
  });

  it('strips CR/LF from the rendered subject', async () => {
    const res = await call({ variables: { firstName: 'Maria\r\nBcc: attacker@example.com', programName: 'IT' } });
    const json = await res.json();
    expect(json.subject).toBe('Welcome Maria Bcc: attacker@example.com');
  });

  it('treats regex metacharacters in variable keys literally instead of returning 500', async () => {
    const res = await call({ variables: { 'firstName(.*)+': 'X', '[': 'Y', firstName: 'Maria' } });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.subject).toBe('Welcome Maria');
    expect(json.html).toContain('{programName}');
  });
});
