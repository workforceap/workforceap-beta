import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { installNativeDialogStub } from '@/tests/helpers/nativeDialogStub';
import MemberDuplicatesClient from './MemberDuplicatesClient';

installNativeDialogStub();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function group(name: string) {
  const canonicalEmail = name + '@example.invalid';
  const members = ['keep', 'other'].map((suffix) => ({
    id: name + '-' + suffix, fullName: name + ' ' + suffix, email: canonicalEmail,
    createdAt: '2026-01-01', updatedAt: '2026-01-01', profile: null,
    memberProgramProgress: [], courseProgress: [], _count: {},
  }));
  return { canonicalEmail, members };
}

it('shows a refused merge next to the selected pair and clears it on retry', async () => {
  const message = 'The duplicate account has saved lab work.';
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ groups: [group('first'), group('second')] }))
    .mockResolvedValueOnce(Response.json({ error: message }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ repointed: [], mergedFields: [] }));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('scrollTo', vi.fn());
  render(<MemberDuplicatesClient />);
  const buttons = await screen.findAllByRole('button', { name: 'Merge selected' });
  const submit = async () => {
    fireEvent.click(buttons[1]);
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }));
  };
  await submit();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(message);
  const second = within(screen.getByRole('group', { name: 'second@example.invalid' }));
  expect(second.getByRole('alert')).toBe(alert);
  expect(second.getByRole<HTMLInputElement>('radio', { name: 'Keep second keep' }).checked).toBe(true);
  expect(screen.queryByText('Merge complete.')).toBeNull();
  fireEvent.click(second.getByRole('radio', { name: 'Keep second other' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(second.getByRole('radio', { name: 'Keep second keep' }));
  await submit();
  await screen.findByText('Merge complete.');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Merge selected' })).toEqual([buttons[0]]);
});
