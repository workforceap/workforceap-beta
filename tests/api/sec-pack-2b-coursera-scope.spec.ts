// @vitest-environment node
/**
 * Sec Pack 2B — the Coursera link-health audit, auto-heal and pending replay
 * must stay inside one tenant when an organizationId is given, and keep the
 * global behavior for zero-arg callers (cron, super admin, scripts) (#2946).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  executeRawUnsafe: vi.fn(),
  userFindMany: vi.fn(),
  stmtFindMany: vi.fn(),
  stmtFindFirst: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/prisma', () => {
  const client = {
    $queryRaw: mocks.queryRaw,
    $executeRaw: mocks.executeRaw,
    $executeRawUnsafe: mocks.executeRawUnsafe,
    user: { findMany: mocks.userFindMany },
    xapiStatement: { findMany: mocks.stmtFindMany, findFirst: mocks.stmtFindFirst },
  };
  return {
    prisma: { ...client, $transaction: async (fn: (tx: typeof client) => unknown) => fn(client) },
  };
});
vi.mock('@/lib/xapi/inboundStatementPipeline', () => ({ handleInboundParsedStatement: vi.fn() }));
vi.mock('@/lib/xapi/statements', () => ({ parseXapiStatement: vi.fn(() => null) }));
vi.mock('@/lib/xapi/storage', () => ({ markXapiStatementProcessed: vi.fn() }));
vi.mock('@/lib/xapi/xapiStatementRowToRaw', () => ({ xapiStatementRowToRawStatement: vi.fn() }));
vi.mock('@/lib/coursera/mapIdentityAndProgress.server', () => ({ mapCourseraIdentityAndProgress: vi.fn() }));

import { auditCourseraLinkHealth } from '@/lib/coursera/linkHealth';
import { autoHealUnmatchedXapiEvents } from '@/lib/xapi/reprocess';
import { replayPendingXapiStatements } from '@/lib/coursera/replayPendingXapi';

type RawCall = { text: string; values: unknown[] };

/** Flatten a tagged-template $queryRaw call, inlining nested Prisma.sql fragments. */
function flatten(strings: TemplateStringsArray | readonly string[], values: unknown[]): RawCall {
  let text = '';
  const out: unknown[] = [];
  strings.forEach((part, i) => {
    text += part;
    if (i >= values.length) return;
    const value = values[i] as Prisma.Sql | unknown;
    if (value && typeof value === 'object' && 'strings' in (value as object) && 'values' in (value as object)) {
      const nested = flatten((value as Prisma.Sql).strings, (value as Prisma.Sql).values as unknown[]);
      text += nested.text;
      out.push(...nested.values);
    } else {
      text += '?';
      out.push(value);
    }
  });
  return { text: text.replace(/\s+/g, ' '), values: out };
}

function rawCalls(): RawCall[] {
  return mocks.queryRaw.mock.calls.map(([strings, ...values]) => flatten(strings, values));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('information_schema.tables')) return [{ exists: true }];
    if (text.includes('GROUP BY completion_status')) return [{ completion_status: 'unmatched', n: BigInt(2) }];
    return [{ n: BigInt(1) }];
  });
  mocks.stmtFindMany.mockResolvedValue([]);
  mocks.stmtFindFirst.mockResolvedValue(null);
});

describe('auditCourseraLinkHealth', () => {
  it('filters every count to the given organization', async () => {
    const health = await auditCourseraLinkHealth({ organizationId: 'org-a' });
    expect(health.xapiEvents.unmatched).toBe(2);

    const counts = rawCalls().filter((c) => !c.text.includes('information_schema'));
    // 7 count queries + the xAPI status breakdown
    expect(counts).toHaveLength(8);
    for (const call of counts) {
      expect(call.text).toMatch(/organization_id = \?/);
      expect(call.values).toContain('org-a');
      expect(call.values.every((v) => v === 'org-a')).toBe(true);
    }

    const mapping = counts.find((c) => c.text.includes('FROM coursera_identity_mappings cim JOIN users'));
    expect(mapping?.text).toContain('u.deleted_at IS NULL');
    expect(mapping?.text).toContain('(cim.organization_id IS NULL OR cim.organization_id = ?)');

    const healable = counts.filter((c) => c.text.includes('user_id IS NULL'));
    expect(healable).toHaveLength(2);
    for (const call of healable) {
      expect(call.text).toContain('mu.organization_id = ?');
      expect(call.text).toContain('u.organization_id = ?');
    }

    const status = counts.find((c) => c.text.includes('GROUP BY completion_status'));
    expect(status?.text).toContain('FROM coursera_xapi_events WHERE organization_id = ? GROUP BY');
  });

  it('keeps the global queries when no organization is given', async () => {
    await auditCourseraLinkHealth();
    const counts = rawCalls().filter((c) => !c.text.includes('information_schema'));
    expect(counts).toHaveLength(8);
    for (const call of counts) {
      expect(call.text).not.toContain('organization_id');
      expect(call.values).toEqual([]);
    }
  });

  it('treats a blank organizationId as global (caller must gate who gets that)', async () => {
    await auditCourseraLinkHealth({ organizationId: '   ' });
    const counts = rawCalls().filter((c) => !c.text.includes('information_schema'));
    for (const call of counts) expect(call.values).toEqual([]);
  });
});

describe('autoHealUnmatchedXapiEvents', () => {
  beforeEach(() => {
    mocks.queryRaw.mockResolvedValue([]);
  });

  it('selects only the organization events and replays only its statements', async () => {
    await autoHealUnmatchedXapiEvents(200, { organizationId: 'org-a' });
    const select = rawCalls().find((c) => c.text.includes('FROM coursera_xapi_events cxe'));
    expect(select?.text).toContain('AND cxe.organization_id = ?');
    expect(select?.values).toEqual(['org-a', 200]);
    expect(mocks.stmtFindMany.mock.calls[0][0].where).toMatchObject({ processed: false, organizationId: 'org-a' });
  });

  it('stays global for the cron / super-admin call', async () => {
    await autoHealUnmatchedXapiEvents(50);
    const select = rawCalls().find((c) => c.text.includes('FROM coursera_xapi_events cxe'));
    expect(select?.text).not.toContain('organization_id = ?');
    expect(select?.values).toEqual([50]);
    expect(mocks.stmtFindMany.mock.calls[0][0].where).not.toHaveProperty('organizationId');
  });
});

describe('replayPendingXapiStatements', () => {
  it('adds the organization to the pending-statement predicate', async () => {
    await replayPendingXapiStatements(10, { organizationId: 'org-b' });
    const args = mocks.stmtFindMany.mock.calls[0][0];
    expect(args.where).toMatchObject({ processed: false, organizationId: 'org-b' });
    expect(args.take).toBe(10);
  });

  it('is unchanged without an organization', async () => {
    await replayPendingXapiStatements(10);
    expect(mocks.stmtFindMany.mock.calls[0][0].where).not.toHaveProperty('organizationId');
  });
});
