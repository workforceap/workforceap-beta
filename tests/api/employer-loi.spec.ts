// @vitest-environment node
/**
 * GET/POST /api/employer/loi reads and writes the caller's hiring intent.
 * Unsigned is 401 before the employer check. A non-employer is 403 before
 * parse. GET currently says "Forbidden" (pinned); POST says
 * "Forbidden — employer access required". GET returns contactEmail PII for
 * the caller employer only. POST currently parses "25+" as 25 (pinned).
 * Org-resolution 403 lives in sec-pack-2b-tenant-scope.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isEmployer: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  upsert: vi.fn(),
  create: vi.fn(),
  logAuditEvent: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isEmployer: h.isEmployer,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    employerHiringIntent: { findFirst: h.findFirst, create: h.create },
    employer: { upsert: h.upsert },
  },
}));

const { GET, POST } = await import('@/app/api/employer/loi/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440010';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440020';
const INTENT_ID = '550e8400-e29b-41d4-a716-446655440030';

const VALID = {
  companyName: 'Acme Clinic',
  contactName: 'Pat Rivera',
  contactEmail: 'pat@acme.test',
  contactPhone: '5125550100',
  hiringCommitment: '6-10',
  preferredPrograms: ['it-support', 'cybersecurity'],
};

function getRequest() {
  return new Request('http://localhost/api/employer/loi');
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/employer/loi', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/employer/loi leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.isEmployer.mockResolvedValue(true);
    h.findFirst.mockResolvedValue({
      id: INTENT_ID,
      employer: {
        companyName: 'Acme Clinic',
        contactName: 'Pat Rivera',
        contactEmail: 'pat@acme.test',
        status: 'pending_approval',
      },
    });
  });

  it('returns 401 before the employer check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isEmployer).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently says Forbidden (not the POST phrasing) when the caller is not an employer', async () => {
    h.isEmployer.mockResolvedValue(false);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns contactEmail PII for the caller employer only', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { employer: { userId: USER_ID } },
      orderBy: { createdAt: 'desc' },
      include: {
        employer: {
          select: {
            companyName: true,
            contactName: true,
            contactEmail: true,
            status: true,
          },
        },
      },
    });
    const body = await res.json();
    expect(body.loi.employer.contactEmail).toBe('pat@acme.test');
  });

  it('returns loi null when the caller has no intent', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ loi: null });
  });

  it('returns 500 when the lookup throws', async () => {
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/employer/loi leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.isEmployer.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.upsert.mockResolvedValue({ id: EMPLOYER_ID });
    h.create.mockResolvedValue({ id: INTENT_ID });
    h.logAuditEvent.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(h.isEmployer).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.isEmployer.mockResolvedValue(false);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden — employer access required' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a write', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid request body' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts the caller employer and creates an intent for the first program', async () => {
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, hiringIntentId: INTENT_ID });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      update: {
        companyName: VALID.companyName,
        contactName: VALID.contactName,
        contactEmail: VALID.contactEmail,
        contactPhone: VALID.contactPhone,
      },
      create: {
        userId: USER_ID,
        organizationId: ORG_ID,
        companyName: VALID.companyName,
        contactName: VALID.contactName,
        contactEmail: VALID.contactEmail,
        contactPhone: VALID.contactPhone,
        status: 'pending_approval',
      },
    });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        employerId: EMPLOYER_ID,
        programSlug: 'it-support',
        seatCount: 6,
        notes: 'Preferred programs: it-support, cybersecurity\nHiring commitment: 6-10 roles/year',
      },
    });
  });

  it('currently parses 25+ as seatCount 25', async () => {
    const res = await POST(postRequest({ ...VALID, hiringCommitment: '25+' }) as never);
    expect(res.status).toBe(200);
    expect(h.create.mock.calls[0][0].data.seatCount).toBe(25);
  });

  it('returns 500 when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
