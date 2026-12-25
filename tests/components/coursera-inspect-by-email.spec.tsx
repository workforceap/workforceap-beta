import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CourseraInspectByEmailCard from '@/components/admin/CourseraInspectByEmailCard';

const zero = { total: 0, pending: 0, processed: 0, unknown: 0, unresolvedCourse: 0, unmatched: 0, received: 0, errors: 0 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows percentage points in both Coursera reports, keeping unknown progress distinct from zero', async () => {
  const email = 'inspected@example.test';
  const values = [0, 1, 0.5, 95.14, 100, null];
  const rows = values.map((overallProgress, i) => ({
    overallProgress, programId: 'example', contentId: String(i), courseId: String(i),
    contentType: 'Course', collectionName: 'Module', approxTotalLearningHrs: 1.5,
  }));
  const request = vi.fn().mockResolvedValueOnce(Response.json({
    email, wap: { userId: null }, identityMappings: [], diagnosis: [],
    coursera: { foundInRoster: false, rosterEntry: null, enrollmentReports: rows, gradebookReports: rows },
    xapiActivity: { statementCount: 0, latestStatementAt: null, unprocessedCount: 0, review: zero },
  }));
  vi.stubGlobal('fetch', request);
  render(<CourseraInspectByEmailCard />);
  fireEvent.change(screen.getByLabelText('Email to inspect'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
  await screen.findByText('gradebookReports (6)');
  const labels = ['0%', '1%', '0.5%', '95.14%', '100%', '—'];
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    ...labels.map((label) => 'Course · ' + label),
    ...labels.map((label) => 'Module · ' + label + ' · 1.5h'),
  ]);
  expect(request).toHaveBeenCalledOnce();
});

it.each([0, 1])('distinguishes processing from credit with %i pending events', async (pending) => {
  const email = 'inspected@example.test';
  const review = { total: 7, pending, processed: 6 - pending, unknown: 1, unresolvedCourse: 3, unmatched: 2, received: 1, errors: 1 };
  const request = vi.fn().mockResolvedValueOnce(Response.json({
    email, wap: { userId: 'member', isMember: true, extraRoles: [], enrollments: [] },
    identityMappings: [], diagnosis: ['A review is needed.'],
    coursera: { foundInRoster: true, rosterEntry: null, enrollmentReports: [], gradebookReports: [] },
    xapiActivity: { statementCount: 11, latestStatementAt: null, unprocessedCount: pending, review },
  }));
  vi.stubGlobal('fetch', request);
  render(<CourseraInspectByEmailCard />);
  fireEvent.change(screen.getByLabelText('Email to inspect'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
  await screen.findByText('xAPI activity');
  expect(document.body).toHaveTextContent('7 flagged events');
  expect(document.body).toHaveTextContent(pending + ' pending');
  expect(document.body).toHaveTextContent((6 - pending) + ' already processed');
  expect(document.body).toHaveTextContent('1 unknown');
  expect(document.body).toHaveTextContent('Unresolved course: 3');
  expect(document.body).toHaveTextContent(/processing does not confirm course credit/i);
  expect(screen.queryByRole('button', { name: 'Sync from Coursera' }) !== null).toBe(pending > 0);
  expect(request).toHaveBeenCalledOnce();
});

it('shows missing schema as unavailable rather than empty, even when statement counts exist', async () => {
  const email = 'inspected@example.test';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
    email, wap: { userId: 'member', isMember: true, extraRoles: [], enrollments: [] },
    mappingUnavailable: true, identityMappings: [], diagnosis: [],
    coursera: { foundInRoster: true, rosterEntry: null, enrollmentReports: [], gradebookReports: [] },
    xapiActivity: { statementCount: 11, latestStatementAt: null, unprocessedCount: null, review: null },
  })));
  render(<CourseraInspectByEmailCard />);
  fireEvent.change(screen.getByLabelText('Email to inspect'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
  await screen.findByText('xAPI event review unavailable.');
  expect(screen.getByText('Identity mappings unavailable.')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/0 pending|No mapping rows/);
  expect(screen.queryByRole('button', { name: 'Sync from Coursera' })).toBeNull();
});

it('does not label a blocked provider lookup as a negative roster match or offer actions', async () => {
  const email = 'inspected@example.test';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
    email, wap: { userId: 'member', isMember: false, extraRoles: [], enrollments: [] },
    mappingUnavailable: false, identityMappings: [], diagnosis: [],
    coursera: { foundInRoster: null, rosterEntry: null, enrollmentReports: [], gradebookReports: [] },
    xapiActivity: { statementCount: 0, latestStatementAt: null, unprocessedCount: 0, review: zero },
  })));
  render(<CourseraInspectByEmailCard />);
  fireEvent.change(screen.getByLabelText('Email to inspect'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
  await screen.findByText('xAPI activity');
  expect(document.body).toHaveTextContent('In roster: unavailable');
  expect(screen.queryByRole('button', { name: /Sync from Coursera|Add to WorkforceAP/ })).toBeNull();
});
