// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadProgramMembershipEvidence } from '@/lib/coursera/programMembershipEvidence';

const reports = vi.hoisted(() => vi.fn());
vi.mock('@/lib/coursera/b4bClient', () => ({ getEnrollmentReports: reports }));

const alice = {
  userId: 'a', programId: 'p',
  roster: { email: 'Alice@example.test', externalId: 'Id-A', membershipProgramIds: ['p'] },
};
const bob = {
  userId: 'b', programId: 'p',
  roster: { email: 'bob@example.test', membershipProgramIds: ['p'], membershipState: '  ' },
};
const row = {
  email: ' alice@example.test ', externalId: 'Id-A', programId: 'p', contentId: 'one',
  membershipState: 'MEMBER', isCompleted: false,
};
const page = (elements: unknown[], paging: { total?: number; next?: number } = {}) => ({ elements, paging });
const load = (signal = new AbortController().signal) => loadProgramMembershipEvidence([alice, bob], signal);

afterEach(() => {
  reports.mockReset();
  vi.useRealTimers();
});

describe('missing roster state: corroborate membership per program, not per learner', () => {
  it('uses matching reports across a provider-capped page, accepting normalized email and exact external ID', async () => {
    reports.mockResolvedValueOnce(page([{ ...row, email: undefined }], { total: 2, next: 1 }))
      .mockResolvedValueOnce(page([{ ...row, email: '', externalId: ' BOB@EXAMPLE.TEST ', membershipState: ' active ' }], { total: 2 }));
    expect(await load()).toEqual(new Map([['a', 'confirmed'], ['b', 'confirmed']]));
    expect(reports.mock.calls).toEqual([0, 1].map((start) => [{ byProgramId: true, programId: 'p', start, limit: 1000 }]));
  });

  it('does not query or override an explicit roster status or a different program', async () => {
    for (const roster of [
      { ...alice.roster, membershipState: 'INVITED' }, { ...alice.roster, membershipState: 'MEMBER' },
      { ...alice.roster, membershipProgramIds: ['other'] }, { email: 'alice@example.test' },
    ]) {
      expect(await loadProgramMembershipEvidence([{ ...alice, roster }], new AbortController().signal)).toEqual(new Map());
    }
    expect(reports).not.toHaveBeenCalled();
  });

  it('ignores nonmatches, activity alone, and unknown states', async () => {
    for (const report of [
      { ...row, email: 'nobody@example.test', externalId: 'id-a' },
      { ...row, membershipState: undefined, isCompleted: true },
      { ...row, membershipState: 'INVITED' }, { ...row, membershipState: 'UNRECOGNIZED' },
    ]) {
      reports.mockResolvedValueOnce(page([report]));
      expect(await load()).toEqual(new Map());
    }
  });

  it('cannot join two different identities using only one agreeing field', async () => {
    reports.mockResolvedValueOnce(page([row, { ...row, email: bob.roster.email }]));
    expect(await load()).toEqual(new Map([['a', 'conflict'], ['b', 'conflict']]));
    reports.mockResolvedValueOnce(page([{ ...row, externalId: 'id-a' }]));
    expect((await load()).get('a')).toBe('conflict');
  });

  it('does not confirm two roster owners for the same identifier', async () => {
    reports.mockResolvedValue(page([row]));
    const result = await loadProgramMembershipEvidence([
      alice, { ...bob, roster: { ...bob.roster, externalId: 'Id-A' } },
    ], new AbortController().signal);
    expect(result).toEqual(new Map([['a', 'conflict'], ['b', 'conflict']]));
  });

  it('withholds a positive when other course records disagree or indicate removal', async () => {
    for (const conflict of [{ membershipState: 'REMOVED' }, { membershipState: 'INACTIVE' }, { isRemovedFromProgram: true }]) {
      reports.mockResolvedValueOnce(page([row, { ...row, contentId: 'two', ...conflict }]));
      expect((await load()).get('a')).toBe('conflict');
    }
    reports.mockResolvedValueOnce(page([row, { ...row, contentId: 'two', membershipState: undefined }]));
    expect((await load()).has('a')).toBe(false);
  });

  it('discards early positives for wrong program, malformed data and inconsistent paging', async () => {
    for (const last of [
      page([null], { total: 2 }), page([{ ...row, programId: 'other' }], { total: 2 }),
      page([{ ...row, membershipState: 3 }], { total: 2 }), page([row], { total: 1 }),
      page([row], { total: 2, next: 8 }), page([row], {}), page([], { total: 2 }),
    ]) {
      reports.mockResolvedValueOnce(page([row], { next: 1, total: 2 })).mockResolvedValueOnce(last);
      expect(await load()).toEqual(new Map());
    }
  });

  it('rejects a promised next page that returns no rows, and apparent repeated pages', async () => {
    for (const last of [page([]), page([{ ...row, id: 'e1' }])]) {
      reports.mockResolvedValueOnce(page([{ ...row, id: 'e1' }], { next: 1 })).mockResolvedValueOnce(last);
      expect(await load()).toEqual(new Map());
    }
  });

  it('rejects a repeated id-less report across pages but accepts distinct courses for one learner', async () => {
    reports.mockResolvedValueOnce(page([row], { total: 2, next: 1 }))
      .mockResolvedValueOnce(page([{ ...row }], { total: 2 }));
    expect(await load()).toEqual(new Map());

    reports.mockResolvedValueOnce(page([row], { total: 2, next: 1 }))
      .mockResolvedValueOnce(page([{ ...row, contentId: 'two' }], { total: 2 }));
    expect(await load()).toEqual(new Map([['a', 'confirmed']]));
  });

  it('applies one ten-page ceiling across all programs', async () => {
    const other = { ...bob, programId: 'p2', roster: { ...bob.roster, membershipProgramIds: ['p2'] } };
    reports.mockImplementation(({ start, programId }) => {
      if (programId === 'p') return page([row], { total: 1 });
      return page([{ ...row, contentId: String(start), email: bob.roster.email, externalId: bob.roster.email, programId }], { next: start + 1, total: 12 });
    });
    const result = await loadProgramMembershipEvidence([alice, other], new AbortController().signal);
    expect(reports).toHaveBeenCalledTimes(10);
    expect(result.has('b')).toBe(false);
  });

  it('handles cancellation and expires even when the Business client never settles', async () => {
    vi.useFakeTimers();
    reports.mockImplementation(() => new Promise(() => {}));
    const abort = new AbortController();
    const running = load(abort.signal);
    abort.abort();
    expect(await running).toEqual(new Map());
    expect(await load(abort.signal)).toEqual(new Map());
    const overdue = load();
    await vi.advanceTimersByTimeAsync(12_001);
    expect(await overdue).toEqual(new Map());
    expect(reports).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never trusts or exposes an incomplete response after a provider error', async () => {
    reports.mockResolvedValueOnce(page([row], { next: 1 })).mockRejectedValueOnce(new Error('private provider text'));
    expect(await load()).toEqual(new Map());
  });
});
