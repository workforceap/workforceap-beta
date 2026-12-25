import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CourseraReconcileCard, { UnlinkedCourseraAccounts } from '@/components/admin/CourseraReconcileCard';
import type { HealthRow } from '@/lib/coursera/integrationHealth';
import type { IntegrationReport } from '@/lib/coursera/integrationReport';

const missing: HealthRow = {
  userId: 'student-1', fullName: 'Taylor Kim', email: 'taylor@example.test',
  status: 'missing-assignment', assignment: 'missing', approved: false, program: null,
  reason: 'Progress without an assignment.', nextStep: 'Check the approved roster.',
  completed: 12, lastActivityAt: '2026-12-19T12:00:00Z', lastSyncedAt: '2026-12-21T12:00:00Z',
  membership: 'confirmed',
};
const synced: HealthRow = {
  ...missing, userId: 'student-2', fullName: 'Charlie James', email: 'charlie@example.test',
  status: 'synced', assignment: 'assigned', approved: true, program: 'IT Support',
  reason: 'Course IDs agree.', nextStep: 'No action needed.',
};
function report(changes: Partial<IntegrationReport> = {}, status = 200) {
  return Response.json({
    ranAt: '2026-12-21T13:00:00Z', coverage: 'complete', truncated: false, total: 2,
    nextCursor: null, rows: [missing, synced], ...changes,
  }, { status });
}
function setup() {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  render(<CourseraReconcileCard />);
  return request;
}
const check = () => fireEvent.click(screen.getByRole('button', { name: 'Check learners' }));
const results = async () => within(await screen.findByRole('table', { name: 'Learner integration health' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Coursera integration health', () => {
  it('only checks when requested, shows evidence and filters locally without a learner write', async () => {
    const request = setup().mockResolvedValueOnce(report());
    expect(request).not.toHaveBeenCalled();
    expect(screen.queryByText('Unlinked Coursera accounts')).toBeNull();
    expect(screen.getByRole('link', { name: 'Inspect by email' })).toHaveAttribute('href', '/admin/coursera?ui=legacy#inspect-by-email');
    check();
    const rows = await results();
    const row = within(rows.getByRole('row', { name: /Taylor Kim/ }));
    expect(row.getByText('Assignment missing')).toBeInTheDocument();
    expect(row.getByText('12 completed')).toBeInTheDocument();
    expect(row.getByRole('link', { name: /Review learner/ })).toHaveAttribute('href', '/admin/members/student-1');
    fireEvent.click(row.getByRole('button', { name: /Show details/ }));
    expect(rows.getByText('Check the approved roster.')).toBeInTheDocument();
    expect(rows.getByText('No approval recorded')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Assignment missing 1/ }));
    expect(rows.queryByText('Charlie James')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Charlie' } });
    expect(screen.getAllByText('No learners match your filters').length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    expect((await results()).getByText('Charlie James')).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/api/admin/coursera/reconcile?limit=1000', expect.objectContaining({ cache: 'no-store' }));
    expect(request.mock.calls[0][1].method ?? 'GET').toBe('GET');
  });

  it('breaks down unverified reasons in this batch and resets the reason when searching', async () => {
    const request = setup().mockResolvedValueOnce(report({ rows: [
      { ...missing, status: 'unverified', membership: 'listed', reason: 'Active status unknown.' },
      { ...synced, status: 'unverified', reason: 'Approval missing.' },
    ] }));
    check();
    const table = await results();
    fireEvent.click(screen.getByRole('button', { name: /Unverified 2/ }));
    const select = screen.getByRole('combobox', { name: 'Reason for review' });
    expect(within(select).getByRole('option', { name: 'Active status unknown. (1)' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'Active status unknown.' } });
    expect(table.queryByText('Charlie James')).toBeNull();
    fireEvent.click(table.getByRole('button', { name: /Show details/ }));
    expect(table.getByText('Listed · active status unknown')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Charlie' } });
    expect(table.getByText('Charlie James')).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('expresses bounded history as a lower bound, including on mobile', async () => {
    setup().mockResolvedValueOnce(report({ rows: [{ ...missing, evidenceTruncated: true }], total: 1 }));
    check();
    expect((await results()).getByText('At least 12 completed')).toBeInTheDocument();
    const mobile = within(screen.getByRole('article'));
    expect(mobile.getByText('At least 12 completed')).toBeInTheDocument();
    expect(mobile.getByText('Partial history')).toBeInTheDocument();
  });

  it('preserves local evidence on a provider outage and clears it if the next request loses authorization', async () => {
    const request = setup()
      .mockResolvedValueOnce(report({ rows: [{ ...missing, membership: 'unknown' }], total: 1, coverage: 'failed' }, 502))
      .mockResolvedValueOnce(Response.json({ error: 'INTERNAL_DIAGNOSTIC' }, { status: 403 }));
    check();
    expect((await results()).getByText('12 completed')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/WorkforceAP records only/);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(/admin access/i);
    expect(screen.queryByText('INTERNAL_DIAGNOSTIC')).toBeNull();
    expect(screen.queryByText('Taylor Kim')).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps a partial roster separate from the local batch and encodes the next cursor', async () => {
    const request = setup()
      .mockResolvedValueOnce(report({ rows: [missing], truncated: true, coverage: 'partial', nextCursor: 'a&b' }))
      .mockResolvedValueOnce(report({ rows: [synced] }));
    check();
    await results();
    expect(screen.getByRole('alert')).toHaveTextContent(/partial/i);
    expect(screen.getByText(/1 of 2/)).toHaveTextContent(/batch/);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Taylor' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next batch' }));
    await screen.findAllByText('Charlie James');
    expect(request.mock.calls[1][0]).toBe('/api/admin/coursera/reconcile?limit=1000&cursor=a%26b');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.queryByText('Taylor Kim')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next batch' })).toBeNull();
  });

  it('paginates the current batch and resets the page when staff search for a program', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      ...missing, fullName: `Learner ${i}`, userId: `test-${i}`, email: `person-${i}@example.test`,
    }));
    const request = setup().mockResolvedValueOnce(report({ rows: [...rows, synced], total: 51 }));
    check();
    expect((await results()).queryByText('Charlie James')).toBeNull();
    const [pager] = screen.getAllByRole('navigation', { name: 'Learner results pages' });
    fireEvent.click(within(pager).getByRole('button', { name: 'Go to next page' }));
    expect((await results()).getByText('Charlie James')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'it support' } });
    expect((await results()).getByText('Charlie James')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps provider diagnostics private and offers a fresh check instead of claiming an empty roster', async () => {
    setup().mockResolvedValueOnce(Response.json({ error: 'PRIVATE_UPSTREAM' }, { status: 502 }))
      .mockResolvedValueOnce(report({ rows: [], total: 0 }));
    const panel = within(screen.getByRole('region', { name: 'Integration Health Center' }));
    check();
    expect(await panel.findByRole('alert')).toHaveTextContent('Could not check learners');
    expect(screen.queryByText(/PRIVATE_UPSTREAM|No WorkforceAP learners/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await panel.findByRole('status')).toHaveTextContent('No WorkforceAP learners to display');
  });
});

describe('Legacy unlinked account review', () => {
  it('waits for manual lookup, pages within one program and clears private results on close or error', async () => {
    const page = (email: string, nextCursor: string | null) =>
      Response.json({ rows: [{ email, fullName: null }], total: 2, nextCursor, programId: 'ABC-1' });
    const request = vi.fn()
      .mockResolvedValueOnce(page('first@example.test', '100'))
      .mockResolvedValueOnce(page('second@example.test', null))
      .mockResolvedValueOnce(Response.json({ error: 'PRIVATE_DIAGNOSTIC' }, { status: 403 }));
    vi.stubGlobal('fetch', request);
    render(<UnlinkedCourseraAccounts />);
    const disclosure = screen.getByText('Unlinked Coursera accounts');
    fireEvent.click(disclosure);
    const button = await screen.findByRole('button', { name: 'Find unlinked accounts' });
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText('first@example.test')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Inspect by email' })).toHaveAttribute('href', '#inspect-by-email');
    fireEvent.click(screen.getByRole('button', { name: 'Next accounts' }));
    expect(await screen.findByText('second@example.test')).toBeInTheDocument();
    expect(screen.queryByText('first@example.test')).toBeNull();
    fireEvent.click(disclosure);
    await waitFor(() => expect(screen.queryByText('second@example.test')).toBeNull());
    fireEvent.click(disclosure);
    fireEvent.change(await screen.findByRole('textbox', { name: /Coursera program ID/ }), { target: { value: 'XYZ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find unlinked accounts' }));
    expect(await screen.findByText(/Could not check unlinked/)).toBeInTheDocument();
    expect(screen.queryByText('PRIVATE_DIAGNOSTIC')).toBeNull();
    const base = '/api/admin/coursera/reconcile?unlinked=1&limit=100';
    expect(request.mock.calls.map(([url]) => url)).toEqual([base, base + '&programId=ABC-1&cursor=100', base + '&programId=XYZ']);
    for (const [, init] of request.mock.calls) {
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.cache).toBe('no-store');
    }
  });
});
