import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { ensureUserInDb } from '@/lib/auth/ensureUser';
import { readJsonObjectBody } from '@/lib/api/readJsonBody';
import { buildVoiceInterviewRecord } from '@/lib/ai/interviewSessionRecord';
import { saveAIToolResult } from '@/lib/ai/saveResult';
import { prisma } from '@/lib/db/prisma';
import { getVoiceCoachTranscriptRecipients, sendVoiceCoachTranscriptEmail } from '@/lib/email';
import { completeCareerOsInterviewActions } from '@/lib/workflows/completeCareerOsActions';
import { updateCoachMemory, type CoachTurn } from '@/lib/coach/memory';

import { withApiGuc } from '@/lib/db/withRequestGuc';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';
import { persistEvent } from '@/lib/events/track';

type TranscriptTurn = { role: 'agent' | 'user'; text: string };

function normalizeTranscript(input: unknown): TranscriptTurn[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((turn): TranscriptTurn => ({
      role: turn && typeof turn === 'object' && 'speaker' in turn && turn.speaker === 'agent' ? 'agent' :
        turn && typeof turn === 'object' && 'role' in turn && turn.role === 'agent' ? 'agent' : 'user',
      text: turn && typeof turn === 'object' && 'text' in turn && typeof turn.text === 'string' ? turn.text.trim() : '',
    }))
    .filter((turn) => turn.text.length > 0);
}

function hasMeaningfulUserPractice(transcript: TranscriptTurn[]) {
  const userTurns = transcript.filter((turn) => turn.role === 'user');
  const meaningfulTurns = userTurns.filter((turn) => turn.text.trim().length >= 20);
  const totalUserChars = userTurns.reduce((sum, turn) => sum + turn.text.trim().length, 0);
  return meaningfulTurns.length >= 1 && totalUserChars >= 40;
}export const POST = withApiGuc(async (req: NextRequest) => {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  
    const body = await readJsonObjectBody<{
      transcript?: unknown;
      sessionId?: string;
      role?: string;
      interviewType?: string;
    }>(req);
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
  
    const transcript = normalizeTranscript(body.transcript);
    if (transcript.length === 0) {
      return NextResponse.json({ ok: true, skipped: true });
    }
  
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    const sessionId = text(body.sessionId) || null;
    const role = text(body.role);
    const interviewType = text(body.interviewType);
    const meaningfulPractice = hasMeaningfulUserPractice(transcript);
  
    try {
      if (meaningfulPractice) {
        const record = {
          sessionId,
          role: role.slice(0, 200) || 'General practice',
          interviewType: interviewType.slice(0, 40) || 'general',
        };
        await ensureUserInDb(user);
        // History and practice credit commit together, so a retry finds both or neither.
        const isRetry = await prisma.$transaction(async (tx) => {
          // Only plain ids are matched: % and _ are wildcards in a `contains` filter.
          const alreadySaved = sessionId && /^[A-Za-z0-9-]{1,64}$/.test(sessionId)
            ? await tx.aIToolResult.findFirst({
                where: {
                  userId: user.id,
                  toolType: 'interview_coach',
                  output: { contains: `"sessionId":"${sessionId}"` },
                },
                select: { id: true },
              })
            : null;
          if (alreadySaved) return true;

          await saveAIToolResult(
            user.id,
            'interview_coach',
            `Voice interview (${record.interviewType}): ${record.role}`,
            buildVoiceInterviewRecord({ ...record, turns: transcript }),
            undefined,
            tx,
          );
          const alreadyRecorded = sessionId
            ? await tx.memberEvent.findFirst({
                where: {
                  userId: user.id,
                  eventName: 'career_os.interview_practice_completed',
                  entityType: 'voice_interview_session',
                  entityId: sessionId,
                },
                select: { id: true },
              })
            : null;
          if (!alreadyRecorded) {
            await persistEvent({
              userId: user.id,
              eventName: 'career_os.interview_practice_completed',
              entityType: 'voice_interview_session',
              entityId: sessionId ?? `voice-interview-${Date.now()}`,
              sourcePage: '/api/member/voice-interview/transcript',
              metadata: {
                role: role || null,
                interviewType: interviewType || null,
                userTurnCount: transcript.filter((turn) => turn.role === 'user').length,
              },
            }, tx);
          }
          return false;
        });
        // The first request already ran everything below.
        if (isRetry) return NextResponse.json({ ok: true, saved: true });
        await completeCareerOsInterviewActions(user.id).catch((error) => {
          console.error('[voice-interview transcript] completeCareerOsInterviewActions failed', error);
        });
      }
  
      // The memory update is a paid model call on every POST. Meter it in its own
      // bucket so it never spends the member's AI tool quota; skip it when over.
      const lim = await checkAIToolRateLimit(`coach-memory:${user.id}`).catch(() => ({ success: false }));
      if (lim.success) {
        void updateCoachMemory({ userId: user.id, recentTurns: transcript as CoachTurn[] }).catch((err) => {
          console.error('[voice-interview transcript] coach memory update failed:', err);
        });
      }

      // The transcript is safe by now: an email problem must not report it as unsaved.
      try {
        const dbUser = await prisma.$transaction((tx) => tx.user.findUnique({
          where: { id: user.id },
          select: { fullName: true, email: true },
        }));
        const recipients = getVoiceCoachTranscriptRecipients();
        if (recipients.length > 0) {
          await sendVoiceCoachTranscriptEmail({
            to: recipients,
            memberName: dbUser?.fullName?.trim() || user.email || 'WorkforceAP member',
            memberEmail: dbUser?.email?.trim() || user.email || null,
            coachLabel: `Voice Interview${role ? ` (${role})` : ''}`,
            transcriptTurns: transcript,
            highlights: interviewType ? [`Interview type: ${interviewType}`] : [],
            sessionId,
          });
        }
      } catch (emailErr) {
        console.error('[voice-interview transcript] transcript email error', emailErr);
      }
      auditLog({ actorUserId: user.id, action: 'member.voiceInterview.transcriptSaved', targetType: 'VoiceInterviewTranscript', targetId: user.id }).catch(() => {});
      logAuditEvent({ user: { id: user.id, role: 'member' }, verb: 'create', object: { type: 'VoiceInterviewTranscript', id: user.id }, result: { success: true } }).catch(() => {});
      // History counts toward readiness, so only real practice is kept there.
      return NextResponse.json(meaningfulPractice
        ? { ok: true, saved: true }
        : { ok: true, saved: false, reason: 'too_short' });
    } catch (error) {
      console.error('[voice-interview transcript] failed', error);
      return NextResponse.json({ error: 'Failed to save transcript' }, { status: 500 });
    }
  } catch (error) {
    console.error('/member/voice-interview/transcript:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
