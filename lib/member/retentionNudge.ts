import type { ClassifyMemberResult } from "@/lib/member/atRiskScoring";

/**
 * Which member retention email to send, if any.
 *
 * "Let's get unstuck" is only for a real training stall. Study in the last
 * 7 days suppresses it, including when the member is red for a cert or job
 * search reason, or the portal login is old. A reason that names a stall
 * still sends it when this snapshot has no training clock (older callers).
 */
export function retentionNudgeKind(
  classification: ClassifyMemberResult,
): "check_in" | "come_back" | "stuck" | null {
  if (classification.tier === "green") return null;

  const days = classification.daysSinceTraining;
  if (classification.tier === "red" && typeof days === "number" && days < 7)
    return null;

  const explicitStall = classification.reasons.some((reason) => {
    const text = reason.toLowerCase();
    return text.includes("stalled") || text.includes("coursera progress");
  });
  const idleTwoWeeks = typeof days === "number" && days >= 14;
  const noTrainingClockAndLongPortalGap =
    typeof days !== "number" && classification.daysSinceLogin >= 14;

  if (classification.tier === "red") {
    if (explicitStall || idleTwoWeeks || noTrainingClockAndLongPortalGap)
      return "stuck";
    return "come_back";
  }

  return "check_in";
}
