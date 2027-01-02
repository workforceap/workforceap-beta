import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminMemberEnrollmentFundingForm from './AdminMemberEnrollmentFundingForm';

const refresh = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}));

describe('AdminMemberEnrollmentFundingForm', () => {
  beforeEach(() => {
    refresh.mockReset();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('disables enrollment-only funding fields when no primary enrollment exists', () => {
    render(
      <AdminMemberEnrollmentFundingForm
        memberId="member-1"
        enrollmentId={null}
        initial={{
          fundingSource: null,
          fundingNotes: null,
          workspaceEmail: null,
          workspaceEmailProvisioned: false,
        }}
      />,
    );

    expect(screen.getByLabelText('Funding Source')).toBeDisabled();
    expect(screen.getByLabelText('Funding Notes')).toBeDisabled();
    expect(screen.getByLabelText('Workspace Email')).toBeEnabled();
  });

  it('reports a workspace-only save honestly', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, enrollmentFundingSaved: false, workspaceSaved: true }),
    } as Response);

    render(
      <AdminMemberEnrollmentFundingForm
        memberId="member-1"
        enrollmentId={null}
        initial={{
          fundingSource: null,
          fundingNotes: null,
          workspaceEmail: null,
          workspaceEmailProvisioned: false,
        }}
      />,
    );

    fireEvent.change(screen.getByLabelText('Workspace Email'), {
      target: { value: 'member@workforceap.org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Workspace info saved.');
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
      expectedEnrollmentId: null, workspaceEmail: 'member@workforceap.org',
    });
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  });

  it('keeps an unsaved grant bound to the displayed primary and resets it after a program switch', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'This enrollment changed. Reload and try again.',
    }), { status: 409 }));
    const { rerender } = render(
      <AdminMemberEnrollmentFundingForm memberId="member-1" enrollmentId="primary-a" initial={null} />,
    );
    fireEvent.change(screen.getByLabelText('Funding Source'), { target: { value: 'GRANT' } });
    fireEvent.change(screen.getByLabelText('Funding Notes'), { target: { value: 'Award for A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/reload/i);
    expect(refresh).not.toHaveBeenCalled();
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
      expectedEnrollmentId: 'primary-a', fundingSource: 'GRANT', fundingNotes: 'Award for A',
    });
    expect(screen.getByLabelText('Funding Notes')).toHaveValue('Award for A');

    rerender(
      <AdminMemberEnrollmentFundingForm
        memberId="member-1"
        enrollmentId="primary-b"
        initial={{ fundingSource: 'SELF', fundingNotes: 'B', workspaceEmail: null, workspaceEmailProvisioned: false }}
      />,
    );
    expect(screen.getByLabelText('Funding Source')).toHaveValue('SELF');
    expect(screen.getByLabelText('Funding Notes')).toHaveValue('B');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses the committed API result instead of stale enrollment props', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, enrollmentFundingSaved: false, workspaceSaved: true }),
    } as Response);

    render(
      <AdminMemberEnrollmentFundingForm
        memberId="member-1"
        enrollmentId="primary-a"
        initial={{
          fundingSource: null,
          fundingNotes: null,
          workspaceEmail: null,
          workspaceEmailProvisioned: false,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Workspace info saved.');
  });
});
