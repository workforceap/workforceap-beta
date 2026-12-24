// @vitest-environment node
/**
 * Member resource download and progress are caller-userId only. Unsigned is
 * 401. Download 404s an unknown id before a file read. Progress POST currently
 * treats unknown actions and invalid JSON as a `view` write (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getMemberResources: vi.fn(),
  readFileSync: vi.fn(),
  upsert: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
  ensureUserInDb: vi.fn(),
  trackEvent: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(body ?? null, init);
    }
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/content/memberResources', () => ({
  getMemberResources: h.getMemberResources,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, readFileSync: h.readFileSync };
});

vi.mock('@/lib/events/track', () => ({
  trackEvent: h.trackEvent,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    resourceProgress: {
      upsert: h.upsert,
      findUnique: h.findUnique,
      findMany: h.findMany,
    },
  },
}));

const { GET: downloadGET } = await import('@/app/api/member/resources/[id]/download/route');
const { GET: progressGET, POST: progressPOST } = await import(
  '@/app/api/member/resources/[id]/progress/route'
);
const { GET: listGET } = await import('@/app/api/member/resources/progress/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const RESOURCE_ID = 'ats-resume-template';
const FILE_RESOURCE = {
  id: RESOURCE_ID,
  title: 'ATS Resume',
  summary: 'A template.',
  category: 'Resume',
  stage: 'New to workforce',
  tags: ['resume'],
  url: '/dashboard/career-library/ats-resume-template',
  type: 'document' as const,
  file: 'ats-resume-template.md',
};
const PROGRESS = {
  userId: USER_ID,
  resourceId: RESOURCE_ID,
  viewCount: 1,
  completionStatus: 'in_progress',
};

function params(id = RESOURCE_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = RESOURCE_ID) {
  return new Request(`http://localhost/api/member/resources/${id}/download`);
}

function progressRequest(id = RESOURCE_ID, body?: unknown) {
  return new Request(`http://localhost/api/member/resources/${id}/progress`, {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/member/resources/[id]/download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getMemberResources.mockResolvedValue([FILE_RESOURCE]);
    h.readFileSync.mockReturnValue('# ATS template');
  });

  it('returns 401 before the catalog read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await downloadGET(getRequest() as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getMemberResources).not.toHaveBeenCalled();
    expect(h.readFileSync).not.toHaveBeenCalled();
  });

  it('returns 404 without a file read when the id is unknown', async () => {
    const res = await downloadGET(getRequest('missing-resource') as never, params('missing-resource'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.readFileSync).not.toHaveBeenCalled();
  });

  it('serves catalog file bytes with a sanitized attachment name', async () => {
    const res = await downloadGET(getRequest() as never, params());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('# ATS template');
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="ats-resume-template.txt"');
    expect(String(h.readFileSync.mock.calls[0][0])).toMatch(/content[\\/]member-resources[\\/]ats-resume-template\.md$/);
  });

  it('currently forwards a catalog `..` file path into the read (pinned)', async () => {
    h.getMemberResources.mockResolvedValue([
      { ...FILE_RESOURCE, id: 'escape', file: '../../../package.json' },
    ]);
    const res = await downloadGET(getRequest('escape') as never, params('escape'));
    expect(res.status).toBe(200);
    const readPath = String(h.readFileSync.mock.calls[0][0]);
    expect(readPath).not.toMatch(/member-resources[\\/]\.\.[\\/]/);
    expect(readPath.endsWith('package.json')).toBe(true);
    expect(readPath).not.toMatch(/member-resources[\\/]package\.json$/);
  });

  it('falls back to title and summary when the file is missing', async () => {
    h.readFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    const res = await downloadGET(getRequest() as never, params());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('# ATS Resume\n\nA template.\n\nContent not available.');
  });

  it('returns 500 when the catalog throw escapes the file read', async () => {
    h.getMemberResources.mockRejectedValue(new Error('catalog down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await downloadGET(getRequest() as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('GET/POST /api/member/resources/[id]/progress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.upsert.mockResolvedValue(PROGRESS);
    h.findUnique.mockResolvedValue(PROGRESS);
    h.trackEvent.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before a write when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await progressPOST(progressRequest(RESOURCE_ID, { action: 'complete' }) as never, params());
    expect(res.status).toBe(401);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('GET is 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await progressGET(getRequest() as never, params());
    expect(res.status).toBe(401);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('GET looks up the caller userId + resource id only', async () => {
    const res = await progressGET(getRequest() as never, params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ progress: PROGRESS });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId_resourceId: { userId: USER_ID, resourceId: RESOURCE_ID } },
    });
  });

  it('POST complete upserts the caller userId and records resource_completed', async () => {
    const res = await progressPOST(progressRequest(RESOURCE_ID, { action: 'complete' }) as never, params());
    expect(res.status).toBe(200);
    expect(h.ensureUserInDb).toHaveBeenCalledWith({ id: USER_ID });
    expect(h.upsert.mock.calls[0][0].where).toEqual({
      userId_resourceId: { userId: USER_ID, resourceId: RESOURCE_ID },
    });
    expect(h.upsert.mock.calls[0][0].create.userId).toBe(USER_ID);
    expect(h.upsert.mock.calls[0][0].create.completionStatus).toBe('completed');
    expect(h.trackEvent).toHaveBeenCalledWith({
      userId: USER_ID,
      eventName: 'resource_completed',
      entityType: 'resource',
      entityId: RESOURCE_ID,
    });
  });

  it('currently records a view when the action is unknown (pinned)', async () => {
    const res = await progressPOST(progressRequest(RESOURCE_ID, { action: 'hack', userId: 'other' }) as never, params());
    expect(res.status).toBe(200);
    expect(h.upsert.mock.calls[0][0].create.completionStatus).toBe('in_progress');
    expect(h.upsert.mock.calls[0][0].create.userId).toBe(USER_ID);
    expect(h.trackEvent).toHaveBeenCalledWith({
      userId: USER_ID,
      eventName: 'resource_viewed',
      entityType: 'resource',
      entityId: RESOURCE_ID,
    });
  });

  it('currently records a view on invalid JSON (pinned)', async () => {
    const res = await progressPOST(progressRequest(RESOURCE_ID, '{') as never, params());
    expect(res.status).toBe(200);
    expect(h.upsert.mock.calls[0][0].create.completionStatus).toBe('in_progress');
    expect(h.trackEvent).toHaveBeenCalledWith(expect.objectContaining({ eventName: 'resource_viewed' }));
  });

  it('returns 500 Failed to update progress when upsert throws', async () => {
    h.upsert.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await progressPOST(progressRequest(RESOURCE_ID, { action: 'save' }) as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to update progress' });
    spy.mockRestore();
  });
});

describe('GET /api/member/resources/progress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findMany.mockResolvedValue([PROGRESS]);
  });

  it('returns 401 before the list read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await listGET(new Request('http://localhost/api/member/resources/progress') as never);
    expect(res.status).toBe(401);
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists the caller userId only, take 500, keyed by resourceId', async () => {
    const res = await listGET(new Request('http://localhost/api/member/resources/progress') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ progress: { [RESOURCE_ID]: PROGRESS } });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      take: 500,
    });
  });

  it('returns 500 when the list read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await listGET(new Request('http://localhost/api/member/resources/progress') as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
