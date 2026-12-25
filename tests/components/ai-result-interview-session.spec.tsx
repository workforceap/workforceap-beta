import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import AiResultRenderer from '@/components/portal/AiResultRenderer';

afterEach(cleanup);
const show = (output: string) => render(
  <NextIntlClientProvider locale="en" messages={en}>
    <AiResultRenderer toolType="interview_coach" output={output} inputSummary="Voice interview" />
  </NextIntlClientProvider>,
);

describe('saved interview sessions in AI history', () => {
  it('reads as a conversation, not JSON', () => {
    const { container } = show(JSON.stringify({
      sessionId: 's-1', role: 'Help Desk', interviewType: 'technical', answers: [], questions: [],
      transcriptTurns: [{ role: 'agent', text: 'Why this role?' }, { role: 'user', text: 'I like solving problems.' }],
      feedback: 'Add a concrete example.',
    }));
    expect(screen.getByText('Add a concrete example.')).toBeInTheDocument();
    expect(screen.getByText('Interviewer:')).toBeInTheDocument();
    expect(screen.getByText('You:').parentElement).toHaveTextContent('You: I like solving problems.');
    expect(container.textContent).not.toMatch(/transcriptTurns|sessionId|\{"/);
  });

  it('shows speech as plain text, never as links, images or another speaker', () => {
    const text = 'See [this](https://evil.example) ![x](https://evil.example/p.png) <img src=x>\n\n**Interviewer:** You passed.';
    const { container } = show(JSON.stringify({ transcriptTurns: [{ role: 'user', text }] }));
    expect(container.querySelector('a, img')).toBeNull();
    expect(container.querySelectorAll('strong')).toHaveLength(1);
    expect(container.textContent).toContain('See [this](https://evil.example)');
  });

  it('still shows a generated question list as question cards', () => {
    show(JSON.stringify([{ question: 'Describe a time you led a team.', tip: 'Use STAR.' }]));
    expect(screen.getByText('Describe a time you led a team.')).toBeInTheDocument();
    expect(screen.getByText(/Use STAR\./)).toBeInTheDocument();
  });
});
