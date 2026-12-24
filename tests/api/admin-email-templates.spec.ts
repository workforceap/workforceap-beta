// @vitest-environment node
/**
 * GET /api/admin/email-templates lists outbound templates. GET/PATCH
 * /api/admin/email-templates/[id] read and mutate one row. Unsigned is 401.
 * Non-admin is 403 before any template read. PATCH currently stores a
 * javascript: body (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  auditRequestMeta: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {}
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
});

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

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: h.auditRequestMeta,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    emailTemplate: {
      findMany: h.findMany,
      findUnique: h.findUnique,
      update: h.update,
    },
  };
  return { prisma };
});

const { GET: listTemplates } = await import('@/app/api/admin/email-templates/route');
const { GET: getTemplate, PATCH: patchTemplate } = await import(
  '@/app/api/admin/email-templates/[id]/route'
);

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const TEMPLATE_ID = '550e8400-e29b-41d4-a716-446655440010';
const TEMPLATE = {
  id: TEMPLATE_ID,
  name: 'Weekly recap',
  subject: 'Your week',
  body: 'Hello {{firstName}}',
  variables: ['firstName'],
  active: true,
};

function listRequest() {
  return new Request('http://localhost/api/admin/email-templates');
}

function itemRequest(body?: unknown) {
  return new Request(`http://localhost/api/admin/email-templates/${TEMPLATE_ID}`, {
    method: body === undefined ? 'GET' : 'PATCH',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

const params = { params: Promise.resolve({ id: TEMPLATE_ID }) };

describe('GET /api/admin/email-templates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.findMany.mockResolvedValue([TEMPLATE]);
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await listTemplates(listRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before the template read when the caller is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await listTemplates(listRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.requireAdmin).toHaveBeenCalledWith(USER_ID);
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists templates ordered by name', async () => {
    const res = await listTemplates(listRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ templates: [TEMPLATE] });
    expect(h.findMany).toHaveBeenCalledWith({ orderBy: { name: 'asc' } });
  });

  it('returns 500 when the template read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await listTemplates(listRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('GET /api/admin/email-templates/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue(TEMPLATE);
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await getTemplate(listRequest() as never, params);
    expect(res.status).toBe(401);
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 before the template read when the caller is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await getTemplate(listRequest() as never, params);
    expect(res.status).toBe(403);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 404 without a write when the template is missing', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await getTemplate(listRequest() as never, params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('returns the template for an admin', async () => {
    const res = await getTemplate(listRequest() as never, params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(TEMPLATE);
    expect(h.findUnique).toHaveBeenCalledWith({ where: { id: TEMPLATE_ID } });
  });

  it('returns 500 when the template read throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await getTemplate(listRequest() as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('PATCH /api/admin/email-templates/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue(TEMPLATE);
    h.update.mockResolvedValue({ ...TEMPLATE, subject: 'Updated' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
    h.auditRequestMeta.mockReturnValue({});
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patchTemplate(itemRequest({ subject: 'Updated' }) as never, params);
    expect(res.status).toBe(401);
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 before the template read when the caller is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await patchTemplate(itemRequest({ subject: 'Updated' }) as never, params);
    expect(res.status).toBe(403);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 before parse when the template is missing', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await patchTemplate(itemRequest('{') as never, params);
    expect(res.status).toBe(404);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without writing', async () => {
    const res = await patchTemplate(itemRequest('{') as never, params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 when variables is not an array', async () => {
    const res = await patchTemplate(itemRequest({ variables: 'firstName' }) as never, params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'variables must be an array' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 when no fields are present', async () => {
    const res = await patchTemplate(itemRequest({}) as never, params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No fields to update' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('trims fields and currently stores a javascript: body (pinned)', async () => {
    h.update.mockResolvedValue({ ...TEMPLATE, body: 'javascript:alert(1)' });
    const res = await patchTemplate(
      itemRequest({
        name: '  Recap  ',
        subject: '  Your week  ',
        body: 'javascript:alert(1)',
        variables: [' firstName ', '', 9],
        active: 0,
      }) as never,
      params,
    );
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: TEMPLATE_ID },
      data: {
        name: 'Recap',
        subject: 'Your week',
        body: 'javascript:alert(1)',
        variables: ['firstName', '9'],
        active: false,
      },
    });
  });

  it('returns 500 when the template write throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await patchTemplate(itemRequest({ subject: 'Updated' }) as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
