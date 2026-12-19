import { prisma } from '@/lib/db/prisma';
import { INACTIVITY_STALL_DAYS, classifyMemberTrueInactivity } from '@/lib/member/trueInactivityClassifier';
import { recentCounselorOutreach } from './memberActivityWhere';

// Keep the capped candidate scan aligned with the final live gate.
export function inactiveNudgeCutoff() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - INACTIVITY_STALL_DAYS);
  return cutoff;
}

export async function verifyInactiveNudge(member: { id: string; organizationId: string }) {
  const activity = await classifyMemberTrueInactivity(member.id, {
    organizationId: member.organizationId,
    skipCache: true,
  });
  if (activity.verdict !== 'true_inactivity') return activity.verdict;
  // A counselor may have queued or handled this learner while the provider
  // was responding. Honor that decision for the same seven-day window.
  const decision = await prisma.memberEvent.findFirst({
    where: { userId: member.id, ...recentCounselorOutreach() },
    select: { id: true },
  });
  return decision ? 'counselor_outreach' : 'eligible';
}
