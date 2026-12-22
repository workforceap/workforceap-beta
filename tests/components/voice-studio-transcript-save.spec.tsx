import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import { pickPortalClientMessages } from '@/lib/i18n/pickRootClientMessages';
import { VOICE_TRANSCRIPT_SAVED_NOTICE } from '@/lib/ai/voiceDataUse';
import PortalVoiceSession from '@/components/portal/PortalVoiceSession';
import { VoiceStudioKit, type VoiceStudioAgentKey } from '@/components/portal/kit/pages/VoiceStudioKit';

const { startSession } = vi.hoisted(() => ({ startSession: vi.fn() }));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession } }));
let agentParam = 'counselor';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/dashboard/ai-tools',
  useSearchParams: () => new URLSearchParams(`tab=session&agent=${agentParam}`),
}));

type Callbacks = {
  onConnect: () => void;
  onDisconnect: (details: unknown) => void;
  onMessage: (event: unknown) => void;
  onError: (message: unknown) => void;
};
let voice: Callbacks;
let saveResponses: Array<() => Response | Promise<Response>>;
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  if (/\/(voice-)?session$/.test(String(input))) {
    return Response.json({ signedUrl: 'wss://voice.example.test/session' });
  }
  return (saveResponses.shift() ?? (() => Response.json({ saved: true })))();
});
const saves = () => fetchMock.mock.calls.filter(([url]) => !/\/(voice-)?session$/.test(String(url)));
const savedBody = () => JSON.parse(String(saves()[0]![1]!.body));

beforeEach(() => {
  agentParam = 'counselor';
  saveResponses = [];
  fetchMock.mockClear();
  startSession.mockReset();
  startSession.mockImplementation(async (options: Callbacks) => {
    voice = options;
    options.onConnect();
    return { endSession: vi.fn(), getInputVolume: () => 0, getOutputVolume: () => 0 };
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderStudio(agent: VoiceStudioAgentKey = 'counselor') {
  agentParam = agent;
  return render(
    <NextIntlClientProvider locale="en" messages={pickPortalClientMessages(en)}>
      <VoiceStudioKit initialTab="session" initialAgent={agent} />
    </NextIntlClientProvider>,
  );
}
async function talk() {
  fireEvent.click(screen.getByRole('button', { name: /^start session$/i }));
  await screen.findByRole('button', { name: /^end session$/i });
  act(() => {
    voice.onMessage({ source: 'ai', message: 'What are you working toward?' });
    voice.onMessage({ source: 'user', message: 'A help desk job by spring.' });
  });
}
const end = () => fireEvent.click(screen.getByRole('button', { name: /^end session$/i }));

describe('Voice Studio transcript saving', () => {
  it.each([
    ['readiness', '/api/counselor/feedback'],
    ['resume', '/api/member/resume-coach/parse-suggestions'],
    ['mock', '/api/member/voice-interview/transcript'],
    ['counselor', '/api/counselor/feedback'],
    ['business', '/api/member/career-business-coach/completion'],
  ] as const)('%s tells the member first, then saves once to %s', async (agent, endpoint) => {
    renderStudio(agent);
    expect(screen.getByRole('note', { name: 'Voice session data use' })).toHaveTextContent(VOICE_TRANSCRIPT_SAVED_NOTICE);
    await talk();
    end();
    act(() => voice.onDisconnect({}));

    expect(await screen.findByText('SAVED')).toBeInTheDocument();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]![0]).toBe(endpoint);
    expect(savedBody().transcript).toEqual([
      { speaker: 'agent', role: 'agent', text: 'What are you working toward?' },
      { speaker: 'user', role: 'user', text: 'A help desk job by spring.' },
    ]);
  });

  it('sends the interview role and type with a mock interview', async () => {
    renderStudio('mock');
    fireEvent.change(screen.getByLabelText('Target role'), { target: { value: 'Help Desk Technician' } });
    fireEvent.change(screen.getByLabelText('Interview type'), { target: { value: 'technical' } });
    await talk();
    end();
    await screen.findByText('SAVED');
    expect(savedBody()).toMatchObject({
      role: 'Help Desk Technician', interviewType: 'technical', sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('says when a save failed and saves the same conversation on retry', async () => {
    saveResponses = [() => Response.json({ error: 'down' }, { status: 500 })];
    renderStudio();
    await talk();
    end();
    expect(await screen.findByText('NOT SAVED')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save again' }));
    expect(await screen.findByText('SAVED')).toBeInTheDocument();
    expect(saves()).toHaveLength(2);
    expect(saves()[1]![1]!.body).toBe(saves()[0]![1]!.body);
  });

  it('does not call a transcript saved when the server answers 200 without saving', async () => {
    saveResponses = [() => Response.json({ suggestions: [], saved: false })];
    renderStudio('resume');
    await talk();
    end();
    expect(await screen.findByText('NOT SAVED')).toBeInTheDocument();
  });

  it('explains a mock interview that was too short to keep, without offering a retry', async () => {
    saveResponses = [() => Response.json({ ok: true, saved: false, reason: 'too_short' })];
    renderStudio('mock');
    await talk();
    end();
    expect(await screen.findByText('TOO SHORT FOR HISTORY')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save again' })).not.toBeInTheDocument();
  });

  it('sends nothing when the member never spoke', async () => {
    renderStudio();
    fireEvent.click(screen.getByRole('button', { name: /^start session$/i }));
    await screen.findByRole('button', { name: /^end session$/i });
    act(() => voice.onMessage({ source: 'ai', message: 'Hello, are you there?' }));
    end();
    expect(await screen.findByText('ENDED')).toBeInTheDocument();
    expect(saves()).toHaveLength(0);
  });

  it('keeps the conversation when the connection drops', async () => {
    renderStudio();
    await talk();
    act(() => voice.onError('Connection lost'));
    expect(await screen.findByText('SAVED')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Connection lost');
    expect(saves()).toHaveLength(1);
  });

  it.each([
    ['leaving the page', () => cleanup()],
    ['closing the tab', () => act(() => { window.dispatchEvent(new Event('pagehide')); })],
  ])('%s mid-session still saves, with a request that outlives the page', async (_name, leave) => {
    renderStudio();
    await talk();
    leave();
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]![1]!.keepalive).toBe(true);
  });

  it('tries a failed save once more before a new session replaces it, and never resends a saved one', async () => {
    saveResponses = [() => Response.json({ error: 'down' }, { status: 500 })];
    renderStudio();
    await talk();
    end();
    await screen.findByText('NOT SAVED');
    fireEvent.click(screen.getByRole('button', { name: /^start again$/i }));
    await screen.findByText('LIVE');
    expect(saves()).toHaveLength(2);
    expect(saves()[1]![1]!.body).toBe(saves()[0]![1]!.body);

    act(() => voice.onMessage({ source: 'user', message: 'Second session.' }));
    end();
    await screen.findByText('SAVED');
    cleanup();
    expect(saves()).toHaveLength(3);
    expect(String(saves()[2]![1]!.body)).not.toContain('help desk job');
  });

  it('does not let a slow save from the last session relabel the next one', async () => {
    let finish: (response: Response) => void = () => {};
    saveResponses = [() => new Promise<Response>((resolve) => { finish = resolve; })];
    renderStudio();
    await talk();
    end();
    await screen.findByText('SAVING…');
    fireEvent.click(screen.getByRole('button', { name: /^start again$/i }));
    await screen.findByText('LIVE');
    end();
    await act(async () => finish(Response.json({ saved: true })));
    expect(screen.getByText('ENDED')).toBeInTheDocument();
    expect(screen.queryByText('SAVED')).not.toBeInTheDocument();
  });
});

describe('shared voice coach notice', () => {
  it('tells members about saving only on surfaces that save', () => {
    const { rerender } = render(
      <PortalVoiceSession sessionEndpoint="/s" completionEndpoint="/c" title="Coach" description="Practice." />,
    );
    expect(screen.getByText(new RegExp('saves it to your AI history'))).toBeInTheDocument();
    rerender(<PortalVoiceSession sessionEndpoint="/s" title="Coach" description="Practice." />);
    expect(screen.queryByText(new RegExp('saves it to your AI history'))).not.toBeInTheDocument();
    expect(screen.getByText(/to ElevenLabs, our voice provider/)).toBeInTheDocument();
  });
});
