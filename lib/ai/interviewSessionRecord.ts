/**
 * The `interview_coach` AI history row for a whole interview session, shared by
 * the text coach (`/api/interview/history`) and voice interviews.
 */
export type InterviewTurn = { role: 'agent' | 'user'; text: string };

const MAX_TRANSCRIPT_CHARS = 16_000;

export function buildVoiceInterviewRecord(session: {
  sessionId: string | null;
  role: string;
  interviewType: string;
  turns: readonly InterviewTurn[];
}): string {
  // Stop at a whole turn: cutting the serialized JSON would make it unreadable.
  const transcriptTurns: InterviewTurn[] = [];
  let room = MAX_TRANSCRIPT_CHARS;
  for (const turn of session.turns) {
    if (room <= 0) break;
    transcriptTurns.push({ role: turn.role, text: turn.text.slice(0, room) });
    room -= turn.text.length;
  }
  return JSON.stringify({
    sessionId: session.sessionId,
    role: session.role,
    interviewType: session.interviewType,
    answers: [],
    questions: [],
    transcriptTurns,
    feedback: '',
  });
}

/** Null for anything else stored under an interview tool, such as a question list. */
export function parseInterviewSessionRecord(raw: string): { feedback: string; turns: InterviewTurn[] } | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { transcriptTurns, answers, questions, feedback } = data as Record<string, unknown>;
  if (!Array.isArray(transcriptTurns) && !Array.isArray(answers)) return null;

  const spoken = (Array.isArray(transcriptTurns) ? transcriptTurns : [])
    .filter((turn): turn is InterviewTurn => typeof turn?.text === 'string' && turn.text.trim() !== '');
  const typed = (Array.isArray(answers) ? answers : []).flatMap((answer, index): InterviewTurn[] => {
    const question = Array.isArray(questions) ? questions[index] : undefined;
    return [
      ...(typeof question === 'string' && question ? [{ role: 'agent' as const, text: question }] : []),
      { role: 'user', text: String(answer) },
    ];
  });
  return {
    feedback: typeof feedback === 'string' ? feedback.trim() : '',
    turns: spoken.length > 0 ? spoken : typed,
  };
}
