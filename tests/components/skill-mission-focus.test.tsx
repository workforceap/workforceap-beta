import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import SkillMissionChallenge from '@/components/portal/SkillMissionChallenge';
import messages from '@/messages/en.json';

/**
 * Keyboard and screen-reader contract for the challenge dialog: when a step
 * changes, the control the member just used unmounts, so focus must move to
 * the new step's heading instead of dropping to <body> behind the modal.
 */

const mission = {
  key: 'fixture:mission:1', courseSlug: 'fixture-course', programSlug: 'fixture-program', programTitle: 'Fixture program',
  courseTitle: 'Support', missionName: 'Support practice', missionTagline: 'Practice a support case', primaryAxis: 'Service',
  skillLabels: ['Troubleshooting'], scenarioPrompt: 'Describe your support process.', evidenceHint: 'Use concrete observations.',
  quizQuestions: [
    { text: 'How do you start?', options: ['Ask questions', 'Guess', 'Ignore', 'Delete'] as [string, string, string, string] },
    { text: 'What do you record?', options: ['Nothing', 'The steps taken', 'A joke', 'A guess'] as [string, string, string, string] },
  ],
  estimatedMinutes: 15, status: 'ready' as const, completedAt: null, latestResult: null, aiToolResultId: null,
};

const renderChallenge = (ui: React.ReactElement) =>
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="America/New_York">{ui}</NextIntlClientProvider>);

beforeEach(() => {
  // A fresh Response per call: a body can be read once.
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ correct: true, correctIndex: 0, explanation: 'Clarify first.' }), { status: 200 })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('challenge dialog focus between steps', () => {
  it('restores a draft only for its learner and mission in the same tab', async () => {
    const open = (draftOwnerId: string) => renderChallenge(
      <SkillMissionChallenge mission={{ ...mission, draftOwnerId }} initialPhase={2} onClose={vi.fn()} onComplete={vi.fn()} />,
    );
    const first = open('learner-A');
    await userEvent.type(await screen.findByRole('textbox'), 'First draft');
    first.unmount();
    const second = open('learner-B');
    expect(await screen.findByRole('textbox')).toHaveValue('');
    second.unmount();
    open('learner-A');
    expect(await screen.findByRole('textbox')).toHaveValue('First draft');
    await userEvent.clear(screen.getByRole('textbox'));
  });

  it('lands on Close when it opens, then on the heading of each new step', async () => {
    renderChallenge(<SkillMissionChallenge mission={mission} onClose={vi.fn()} onComplete={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close mission' })).toHaveFocus());

    await userEvent.click(screen.getByRole('button', { name: 'Accept mission' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'How do you start?' })).toHaveFocus());

    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    await waitFor(() => expect(screen.getByText('Clarify first.', { exact: false })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'What do you record?' })).toHaveFocus());
  });

  it('moves focus to the scenario heading after the last question', async () => {
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    await waitFor(() => expect(screen.getByText('Clarify first.', { exact: false })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await userEvent.click(screen.getByRole('button', { name: /The steps taken/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /See how you did/ })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /See how you did/ }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Now show it in action' })).toHaveFocus());
  });

  it('lands on the explanation after an answer, so the next Tab reaches Next', async () => {
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    const status = await screen.findByRole('status');
    await waitFor(() => expect(status).toHaveFocus());
    await userEvent.tab();
    expect(screen.getByRole('button', { name: /Next/ })).toHaveFocus();
  });

  it('returns to the options when the answer check fails', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => new Response('{}', { status: 500 }));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check your answer');
    expect(screen.getByRole('button', { name: /Ask questions/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /Ask questions/ })).toHaveFocus());
  });

  it('shows the real 403 reason, keeps the selected option, and hides retry on deterministic failure', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(
      JSON.stringify({ ok: false, error: 'You must complete this course before checking its mission quiz.', code: 'course_incomplete' }),
      { status: 403 },
    ));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Guess/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You must complete this course before attempting its skill mission.');
    expect(alert).not.toHaveTextContent('Could not check your answer');
    expect(screen.getByRole('button', { name: /Guess/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('offers reload recovery when quiz-check returns 409 curriculum_version_mismatch', async () => {
    const onRefresh = vi.fn();
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(
      JSON.stringify({ ok: false, error: 'Updated curriculum', code: 'curriculum_version_mismatch' }),
      { status: 409 },
    ));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} onRefresh={onRefresh} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your program curriculum was updated');
    await userEvent.click(screen.getByRole('button', { name: 'Reload mission' }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('retries the preserved selection from the inline Try again button on transient failure', async () => {
    vi.mocked(fetch)
      .mockImplementationOnce(async () => new Response(JSON.stringify({ ok: false, error: 'Temporary error', code: 'server_error' }), { status: 500 }))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ correct: true, correctIndex: 0, explanation: 'Recovered cleanly.' }), { status: 200 }));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    await screen.findByRole('alert');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Recovered cleanly.', { exact: false })).toBeInTheDocument();
  });

  it('shows the translated connection error when quiz-check loses its connection', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(messages.common.connectionError);
    expect(screen.getByRole('button', { name: /Ask questions/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('allows another quiz check when a server error carries an access code', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: 'not_enrolled' }), { status: 500 }));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={1} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Ask questions/ }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Ask questions/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each([{ ok: false, code: 'not_enrolled' }, { ok: true, verdict: 'passed' }])('does not clear drafts or block retries on contradictory 500 responses: %j', async (body) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 500 }));
    const view = renderChallenge(<SkillMissionChallenge mission={{ ...mission, draftOwnerId: 'error-test' }} initialPhase={2} onClose={vi.fn()} onComplete={vi.fn()} />);
    const draft = 'I reviewed the logs and documented a diagnostic sequence.';
    await userEvent.type(screen.getByRole('textbox'), draft);
    const submit = screen.getByRole('button', { name: 'Submit for coaching' });
    await userEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent(messages.skillMissions.challenge.fallbackError);
    expect(submit).toBeEnabled();
    view.unmount();
    renderChallenge(<SkillMissionChallenge mission={{ ...mission, draftOwnerId: 'error-test' }} initialPhase={2} onClose={vi.fn()} onComplete={vi.fn()} />);
    expect(await screen.findByRole('textbox')).toHaveValue(draft);
    await userEvent.clear(screen.getByRole('textbox'));
  });

  it('lands on the message when a submission fails, so Submit is one Tab away', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ ok: false, error: 'Coaching unavailable. Try again.' }), { status: 503 }));
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={2} onClose={vi.fn()} onComplete={vi.fn()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your scenario response' }), 'I reviewed the logs and documented a diagnostic sequence.');
    await userEvent.click(screen.getByRole('button', { name: 'Submit for coaching' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Submit for coaching' })).toHaveFocus();
  });

  it('keeps every step heading focusable but out of the tab order', () => {
    renderChallenge(<SkillMissionChallenge mission={mission} initialPhase={2} onClose={vi.fn()} onComplete={vi.fn()} />);
    const heading = screen.getByRole('heading', { level: 2, name: 'Now show it in action' });
    expect(heading).toHaveAttribute('tabindex', '-1');
  });
});
