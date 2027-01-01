import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/auth/server', () => ({
  getUser: vi.fn(),
  resolveAuthGucContext: vi.fn(() => Promise.resolve({ role: 'authenticated', userId: 'user-1' })),
}));

vi.mock('@/lib/auth/roles', () => ({
  isSuperAdmin: vi.fn(() => Promise.resolve(false)),
  getEmployerForUser: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: any) => { const { prisma } = await import('@/lib/db/prisma'); return typeof arg === 'function' ? arg(prisma) : Promise.all(arg); }),
    employer: {
      findUnique: vi.fn(),
    },
    job: {
      create: vi.fn(),
    },
  },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: (request: Request) => Promise<Response>) => handler,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkEmployerJobImportRateLimit: vi.fn(),
}));

vi.mock('@/lib/diagnostics', () => ({
  recordWorkflowDiagnostic: vi.fn(),
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('@/lib/ai/parseJob', () => ({
  buildFallbackParsedJobFromScrape: vi.fn(),
  normalizeImportedParsedJob: vi.fn((job) => job),
  parseJobFromText: vi.fn(),
  sanitizeScrapedJobText: vi.fn((text: string) => text),
}));

vi.mock('@/lib/employer/jobCreate', () => ({
  buildEmployerJobCreateData: vi.fn((_orgId, _employerId, data) => data),
  getRouteErrorDetails: vi.fn((error: unknown) => ({
    message: error instanceof Error ? error.message : 'Unknown error',
    code: undefined,
  })),
}));

import { POST } from '@/app/api/employer/jobs/import/route';
import { POST as importBulkPOST } from '@/app/api/employer/jobs/import-bulk/route';
import { getUser } from '@/lib/auth/server';
import { getEmployerForUser } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { checkEmployerJobImportRateLimit } from '@/lib/rate-limit';
import { fetchPageText, fetchSubJobPageText, importJobsFromUrl } from '@/lib/ai/atsProviders';
import { trackEvent } from '@/lib/events/track';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getUser).mockResolvedValue({ id: 'user-1', email: 'employer@example.com' } as any);
  vi.mocked(getEmployerForUser).mockResolvedValue({ employerId: 'employer-1' } as any);
  vi.mocked(prisma.employer.findUnique).mockResolvedValue({ id: 'employer-1', organizationId: 'org-1' } as any);
  vi.mocked(checkEmployerJobImportRateLimit).mockResolvedValue({ success: true, remaining: 9 } as any);

  vi.stubEnv('FIRECRAWL_API_KEY', 'fixture');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unexpected fetch')));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function makeRequest(url: string) {
  return new Request('http://localhost:3000/api/employer/jobs/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, createDraft: false }),
  });
}

describe('POST /api/employer/jobs/import URL safety', () => {
  it.each([
    'http://localhost:3000/internal',
    'http://127.0.0.1:3000/internal',
    'http://10.0.0.5/jobs',
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'ftp://example.com/jobs',
  ])('rejects unsafe import URL %s before fetching', async (url) => {
    const res = await POST(makeRequest(url) as any);

    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(['Provide a valid public job posting URL.', 'Enter a valid http(s) URL']).toContain(body.error);
    expect(fetch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });
});

function makeBulkRequest(body: Record<string, unknown>) {
  return new Request('http://localhost:3000/api/employer/jobs/import-bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/employer/jobs/import-bulk URL safety', () => {
  it.each([
    'http://localhost:3000/internal',
    'http://127.0.0.1:3000/internal',
    'http://169.254.169.254/latest/meta-data',
    'javascript:alert(1)',
  ])('rejects unsafe bulk jobUrls entry %s before tracking or fetching', async (url) => {
    const res = await importBulkPOST(makeBulkRequest({ jobUrls: [url] }) as any);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: url.startsWith('javascript:') ? 'Enter a valid http(s) URL' : 'Provide a valid public job posting URL.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:3000/careers',
    'http://169.254.169.254/latest/meta-data',
    'javascript:alert(1)',
  ])('rejects unsafe bulk careersPageUrl %s before tracking or fetching', async (careersPageUrl) => {
    const res = await importBulkPOST(makeBulkRequest({ careersPageUrl }) as any);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: careersPageUrl.startsWith('javascript:') ? 'Enter a valid http(s) URL' : 'Provide a valid public job posting URL.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });
});

describe('fetchWithFirecrawl URL safety (via real atsProviders)', () => {
  it.each([
    'http://127.0.0.1:3000/internal',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.5/jobs',
    'javascript:alert(1)',
  ])('refuses to call Firecrawl for unsafe URL %s', async (url) => {
    expect(await fetchPageText(url)).toEqual({ error: 'fetch_failed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks the URL even for a provider that goes straight to Firecrawl', async () => {
    const result = await importJobsFromUrl('http://localhost/ats.rippling.com/company/jobs');
    expect(result.jobs).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('job import redirects through the real ATS and outbound policy', () => {
  const url = 'https://careers.example.com/openings';
  const refusal = 'Provide a valid public job posting URL.';

  beforeEach(() => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' },
    }));
  });

  afterEach(() => {
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }));
    expect(prisma.job.create).not.toHaveBeenCalled();
  });

  it('rejects a private redirect on single import without using Firecrawl', async () => {
    const res = await POST(makeRequest(url) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: refusal });
  });

  it.each([{ jobUrls: [url] }, { careersPageUrl: url }])('reports a refused bulk entry for %j', async (body) => {
    const res = await importBulkPOST(makeBulkRequest(body) as never);
    expect(await res.json()).toEqual({ created: [], errors: [{ source: url, error: refusal }] });
  });

  it.each([fetchPageText, fetchSubJobPageText] as const)('does not retry a blocked page through Firecrawl (%s)', async (getPage) => {
    expect(await getPage(url)).toEqual({ error: 'fetch_failed' });
  });
});
