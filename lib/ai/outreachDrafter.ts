import { z } from 'zod';
import { claudeChat } from '@/lib/ai/anthropicChat';
import { sanitizeAIOutput } from '@/lib/ai/postProcess';
import type { InactivityVerdict } from '@/lib/member/trueInactivityClassifier';

export type OutreachDraftMode = 'auto' | 'momentum' | 'stuck_check_in' | 'interview_ready' | 'sync_check';
export type ResolvedOutreachMode = Exclude<OutreachDraftMode, 'auto'>;
export type OutreachChannel = 'email' | 'message';

export type OutreachEvidenceInput = {
  memberFirstName: string;
  programTitle: string | null;
  verdict: InactivityVerdict;
  daysSinceAnyActivity: number;
  activeSources: string[];
  completedCourses: number;
  totalCourses: number;
  percentComplete: number | null;
  lastCourseTitle: string | null;
  skillMissionsPassed: number;
  skillMissionsReady: number;
  wapatScorePct: number | null;
  interviewEligible: boolean;
  interviewRequested: boolean;
  interviewCompleted: boolean;
  attributionName: string;
  attributionIsTeam: boolean;
  channel: OutreachChannel;
};

export type OutreachDraftResult = {
  subject: string;
  body: string;
  recommendedMode: ResolvedOutreachMode;
  evidenceUsed: string[];
  counselorOnlyNote?: string;
  generatedBy: 'ai' | 'template';
};

const draftJsonSchema = z.object({
  subject: z.string().trim().min(3).max(160),
  body: z.string().trim().min(20).max(2_500),
});

export function selectRecommendedOutreachMode(
  input: Pick<
    OutreachEvidenceInput,
    'verdict' | 'interviewEligible' | 'interviewCompleted'
  >,
  requested: OutreachDraftMode,
): ResolvedOutreachMode {
  if (requested !== 'auto') return requested;
  if (input.verdict === 'sync_unverified') return 'sync_check';
  if (input.verdict === 'making_progress') {
    if (input.interviewEligible && !input.interviewCompleted) return 'interview_ready';
    return 'momentum';
  }
  return 'stuck_check_in';
}

export function buildOutreachEvidenceBullets(input: OutreachEvidenceInput): string[] {
  const bullets: string[] = [];
  if (input.programTitle) {
    if (input.totalCourses > 0) {
      bullets.push(
        `${input.programTitle}: ${input.completedCourses}/${input.totalCourses} courses (${input.percentComplete ?? 0}%)`,
      );
    } else {
      bullets.push(`Program: ${input.programTitle}`);
    }
  }
  if (input.lastCourseTitle) bullets.push(`Most recent course: ${input.lastCourseTitle}`);
  if (input.verdict === 'making_progress') {
    bullets.push(`Active learning verified (${input.daysSinceAnyActivity}d ago via ${input.activeSources.slice(0, 3).join(', ') || 'portal'})`);
  } else if (input.verdict === 'sync_unverified') {
    bullets.push('Coursera sync not yet verified — do not accuse learner of stalling');
  } else {
    bullets.push(`Verified idle for ${input.daysSinceAnyActivity} days across all tracked signals`);
  }
  if (input.skillMissionsPassed > 0 || input.skillMissionsReady > 0) {
    bullets.push(`Skill Missions: ${input.skillMissionsPassed} passed, ${input.skillMissionsReady} ready`);
  }
  if (input.wapatScorePct !== null) {
    bullets.push(`WAPAT score: ${Math.round(input.wapatScorePct)}%`);
  }
  if (input.interviewEligible && !input.interviewCompleted) {
    bullets.push(input.interviewRequested ? 'Interview-ready (requested)' : 'Interview-ready');
  }
  return bullets;
}

export function buildTemplateOutreachDraft(
  input: OutreachEvidenceInput,
  mode: ResolvedOutreachMode,
  evidenceUsed: string[],
): OutreachDraftResult {
  const first = input.memberFirstName || 'there';
  const signOff = input.attributionIsTeam
    ? 'The WorkforceAP Counselor Team'
    : input.attributionName;
  const programPhrase = input.programTitle ? ` in ${input.programTitle}` : '';
  const progressLine =
    input.totalCourses > 0
      ? ` You are at ${input.completedCourses} of ${input.totalCourses} courses${input.percentComplete !== null ? ` (${input.percentComplete}%)` : ''}.`
      : '';
  const missionLine =
    input.skillMissionsReady > 0
      ? ` You also have ${input.skillMissionsReady} Skill Mission${input.skillMissionsReady === 1 ? '' : 's'} ready when you want hands-on practice.`
      : '';

  if (mode === 'momentum') {
    return {
      subject: `Great momentum${programPhrase}, ${first}`,
      body: `Hi ${first},\n\nGreat work keeping your training moving${programPhrase}.${progressLine}${missionLine}\n\nReply anytime if you want help planning your next milestone or prepping for interviews.\n\nWarmly,\n${signOff}`,
      recommendedMode: mode,
      evidenceUsed,
      generatedBy: 'template',
    };
  }
  if (mode === 'interview_ready') {
    const wapatNote = input.wapatScorePct !== null ? ` Your WAPAT score (${Math.round(input.wapatScorePct)}%) shows strong readiness.` : '';
    return {
      subject: `Ready for your next step — interview prep`,
      body: `Hi ${first},\n\nYou are making strong progress${programPhrase}.${wapatNote}${progressLine}\n\nWhen you are ready, let's schedule a quick interview check-in or practice session together so you can turn this momentum into offers.\n\nWarmly,\n${signOff}`,
      recommendedMode: mode,
      evidenceUsed,
      generatedBy: 'template',
    };
  }
  if (mode === 'sync_check') {
    return {
      subject: `Quick check-in on your Coursera training${programPhrase}`,
      body: `Hi ${first},\n\nWe noticed your recent Coursera progress hasn't fully synced into your WorkforceAP portal yet, and we want to make sure every course you finish is credited properly.\n\nReply with the email address you use for Coursera (if it's different from your portal login) or let us know how your coursework is going — we'll get it matched up.\n\nWarmly,\n${signOff}`,
      recommendedMode: mode,
      evidenceUsed,
      counselorOnlyNote: 'Coursera sync is unverified. Check identity mapping or B4B sync before sending any stall outreach.',
      generatedBy: 'template',
    };
  }
  return {
    subject: `Checking in on your next step${programPhrase}`,
    body: `Hi ${first},\n\nI wanted to check in personally on how things are going${programPhrase}.${progressLine}\n\nIf anything is getting in the way — schedule, tech, a tricky module, or just deciding what to tackle next — reply here and we'll map out one manageable step for this week.\n\nWarmly,\n${signOff}`,
    recommendedMode: mode,
    evidenceUsed,
    generatedBy: 'template',
  };
}

/**
 * Draft an editable, evidence-backed counselor message. NEVER auto-sends and
 * NEVER receives sensitive WIOA barrier categories. Falls back cleanly to a
 * deterministic template when the LLM chain is unavailable.
 */
export async function draftCounselorOutreach(
  input: OutreachEvidenceInput,
  requestedMode: OutreachDraftMode = 'auto',
): Promise<OutreachDraftResult> {
  const mode = selectRecommendedOutreachMode(input, requestedMode);
  const evidenceUsed = buildOutreachEvidenceBullets(input);

  const toneInstructions: Record<ResolvedOutreachMode, string> = {
    momentum: 'Warm, celebratory check-in recognizing active progress. NEVER imply they are behind, stuck, or inactive.',
    interview_ready: 'Encouraging transition note celebrating training readiness and inviting an interview prep/scheduling step. NEVER imply they are stuck.',
    sync_check: 'Helpful, neutral check-in explaining our Coursera progress sync may be missing their activity. Ask gently to confirm their Coursera email. NEVER accuse them of stalling.',
    stuck_check_in: 'Supportive, zero-guilt personal check-in offering to clear one small blocker this week.',
  };

  const systemPrompt = `You are a WorkforceAP counselor assistant drafting ONE short, warm, plain-language ${input.channel} for a human counselor to review and edit before sending.
Tone rule: ${toneInstructions[mode]}
Sign off as: ${input.attributionIsTeam ? 'The WorkforceAP Counselor Team' : input.attributionName}.
Rules:
- Cite ONLY facts present in the evidence list. Do not invent courses, dates, scores, or promises.
- Keep body between 55 and 140 words. No markdown headings or emojis.
- Return ONLY valid JSON with exact keys: { "subject": string, "body": string }.`;

  const userPrompt = `Member first name: ${input.memberFirstName}
Recommended mode: ${mode}
Verified evidence:
${evidenceUsed.map((b) => `- ${b}`).join('\n') || '- No training facts recorded yet'}

Write the JSON draft now.`;

  try {
    const raw = await claudeChat(systemPrompt, userPrompt, {
      maxTokens: 450,
      temperature: 0.4,
    });
    if (raw) {
      const jsonStr = raw.match(/\{[\s\S]*\}/)?.[0] ?? raw;
      const parsed = draftJsonSchema.safeParse(JSON.parse(jsonStr));
      if (parsed.success) {
        return {
          subject: sanitizeAIOutput(parsed.data.subject),
          body: sanitizeAIOutput(parsed.data.body),
          recommendedMode: mode,
          evidenceUsed,
          ...(mode === 'sync_check'
            ? { counselorOnlyNote: 'Coursera sync is unverified. Check identity mapping or B4B sync before sending any stall outreach.' }
            : {}),
          generatedBy: 'ai',
        };
      }
    }
  } catch (err) {
    console.warn('[outreachDrafter] falling back to template:', err instanceof Error ? err.message : err);
  }

  return buildTemplateOutreachDraft(input, mode, evidenceUsed);
}
