import { prisma } from '@/lib/db/prisma';
import { persistEvent, trackEvent, type TrackEventParams } from '@/lib/events/track';
import { runAfterResponse } from '@/lib/observability/runAfterResponse';
import type { AIToolType, Prisma } from '@prisma/client';

/**
 * Save an AI tool run to the SUBJECT member's history.
 *
 * `userId` is the SUBJECT — the member whose history this lands in. When a
 * counselor/admin runs a tool on behalf of a member ("In-Office Session"),
 * pass the member's id here, then pass `actor` metadata so the member's
 * dashboard can render a "Your session with {actorName}" card.
 *
 * For legacy member self-serve runs, omit `actor` — the subject and actor
 * are the same person, and the analytics events look identical.
 */
export async function saveAIToolResult(
  userId: string,
  toolType: AIToolType,
  inputSummary: string,
  output: string,
  actor?: {
    actorUserId: string;
    actorName: string | null;
    sessionId?: string | null;
    /**
     * Sprint R2 — when a member regenerates a result "with a different angle"
     * we thread the new row back to the prior one so the tool can read its
     * own lineage on the next run.
     */
    parentToolResultId?: string | null;
  },
  tx?: Pick<Prisma.TransactionClient, 'aIToolResult' | 'memberEvent'>,
) {
  const result = await (tx ?? prisma).aIToolResult.create({
    data: {
      userId,
      toolType,
      inputSummary,
      output,
      parentToolResultId: actor?.parentToolResultId ?? null,
    },
    select: { id: true },
  });
  const onBehalf = actor && actor.actorUserId !== userId;
  const baseMetadata: Record<string, unknown> = { toolType };
  if (onBehalf) {
    baseMetadata.actorUserId = actor.actorUserId;
    baseMetadata.actorName = actor.actorName;
    baseMetadata.runOnBehalf = true;
  }
  if (actor?.parentToolResultId) {
    baseMetadata.parentToolResultId = actor.parentToolResultId;
    baseMetadata.regenerated = true;
  }
  // Transactional saves must not emit events for a rolled-back artifact.
  // Other tools keep their existing best-effort, non-blocking analytics.
  const writeEvent = async (event: TrackEventParams) => {
    if (tx) await persistEvent(event, tx);
    else runAfterResponse(`ai-result:${event.eventName}`, () => trackEvent(event));
  };
  await writeEvent({
    userId,
    eventName: 'ai_tool_submitted',
    entityType: 'ai_tool_result',
    entityId: result.id,
    metadata: baseMetadata,
    sessionId: actor?.sessionId ?? undefined,
  });
  await writeEvent({
    userId,
    eventName: 'ai_tool_run_completed',
    entityType: 'ai_tool_result',
    entityId: result.id,
    metadata: { ...baseMetadata, outputLength: output.length },
    sessionId: actor?.sessionId ?? undefined,
  });
  return result.id;
}
