import { prisma } from '@/lib/db/prisma';
import { crossTenantOK, withTenantScope } from '@/lib/tenant/withTenantScope';

export const TEAM_COUNSELOR_ATTRIBUTION = 'our WorkforceAP counselor team';

export type CounselorAttribution = {
  /** True only when a specific active counselor has verified human ownership. */
  isNamed: boolean;
  /** Safe display name (personal name if verified, else team label). */
  displayName: string;
  /** Safe lowercase-friendly noun phrase for mid-sentence prose. */
  sentenceName: string;
  /** Safe capitalized subject label. */
  subjectName: string;
  /** Active verified counselor userId when known (for digest routing). */
  counselorUserId: string | null;
};

export function teamCounselorAttribution(): CounselorAttribution {
  return {
    isNamed: false,
    displayName: 'WorkforceAP counselor team',
    sentenceName: TEAM_COUNSELOR_ATTRIBUTION,
    subjectName: 'Your WorkforceAP counselor team',
    counselorUserId: null,
  };
}

export function namedCounselorAttribution(
  fullName: string,
  counselorUserId: string | null = null,
): CounselorAttribution {
  const cleaned = fullName.trim();
  if (!cleaned || /^your workforceap counselor/i.test(cleaned)) {
    return teamCounselorAttribution();
  }
  return {
    isNamed: true,
    displayName: cleaned,
    sentenceName: cleaned,
    subjectName: cleaned,
    counselorUserId,
  };
}

/**
 * Pure predicate deciding whether a member-facing email may name a specific
 * counselor.
 *
 * Requires ALL of:
 *  - an active `CounselorAssignment`
 *  - `counselor.active === true`
 *  - counselor's `User.deletedAt === null`
 *  - counselor belongs to the member's `organizationId`
 *  - verified human ownership (a counselor-authored message, note, or advisor
 *    session note on the member's record — NOT a silent auto-assign carryover)
 */
export function resolveAttributionFromFacts(facts: {
  memberOrganizationId: string;
  assignment: {
    active: boolean;
    counselor: {
      active: boolean;
      userId: string;
      user: {
        fullName: string | null;
        organizationId: string;
        deletedAt: Date | null;
      };
    };
  } | null;
  hasHumanTouch: boolean;
}): CounselorAttribution {
  const a = facts.assignment;
  if (
    !a ||
    !a.active ||
    !a.counselor?.active ||
    !a.counselor.user ||
    a.counselor.user.deletedAt !== null ||
    a.counselor.user.organizationId !== facts.memberOrganizationId ||
    !facts.hasHumanTouch
  ) {
    return teamCounselorAttribution();
  }
  const fullName = a.counselor.user.fullName?.trim();
  if (!fullName) return teamCounselorAttribution();
  return namedCounselorAttribution(fullName, a.counselor.userId);
}

/**
 * Resolve safe counselor attribution for automated or HITL member outreach.
 *
 * Never attributes an email to a deactivated counselor, a soft-deleted user,
 * a cross-org counselor, or an unowned carryover that was auto-assigned without
 * any human counselor message, note, or session.
 */
export async function resolveSafeCounselorAttribution(
  memberId: string,
  opts: { explicitActorUserId?: string } = {},
): Promise<CounselorAttribution> {
  const member = await crossTenantOK(() => prisma.user.findUnique({
    where: { id: memberId },
    select: { id: true, organizationId: true },
  }));
  if (!member) return teamCounselorAttribution();

  // If a human counselor/admin explicitly clicked Approve/Send in the HITL UI,
  // verify they are active in the same org and attribute to them.
  if (opts.explicitActorUserId) {
    const actor = await withTenantScope(member.organizationId, (db) => db.user.findFirst({
      where: {
        id: opts.explicitActorUserId,
        organizationId: member.organizationId,
        deletedAt: null,
      },
      select: { id: true, fullName: true },
    }));
    if (actor?.fullName?.trim()) {
      return namedCounselorAttribution(actor.fullName, actor.id);
    }
  }

  const assignment = await prisma.counselorAssignment.findFirst({
    where: {
      memberId,
      active: true,
      counselor: {
        active: true,
        user: {
          organizationId: member.organizationId,
          deletedAt: null,
        },
      },
    },
    orderBy: { assignedAt: 'desc' },
    select: {
      active: true,
      counselor: {
        select: {
          active: true,
          userId: true,
          user: {
            select: {
              fullName: true,
              organizationId: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });

  if (!assignment) return teamCounselorAttribution();

  const counselorUserId = assignment.counselor.userId;
  const [messageTouch, noteTouch, sessionNoteTouch] = await Promise.all([
    prisma.message.findFirst({
      where: { thread: { memberId }, authorId: counselorUserId },
      select: { id: true },
    }).catch(() => null),
    prisma.counselorNote.findFirst({
      where: { memberId, authorId: counselorUserId },
      select: { id: true },
    }).catch(() => null),
    prisma.advisorSessionNote.findFirst({
      where: { memberId, authorId: counselorUserId },
      select: { id: true },
    }).catch(() => null),
  ]);

  return resolveAttributionFromFacts({
    memberOrganizationId: member.organizationId,
    assignment,
    hasHumanTouch: Boolean(messageTouch || noteTouch || sessionNoteTouch),
  });
}

/**
 * Helper to sanitize any raw `counselorName` string passed into email templates
 * so generic fallbacks never produce broken grammar like
 * "Send Your WorkforceAP counselor a message".
 */
export function formatCounselorActionClause(counselorName: string | undefined): {
  isTeam: boolean;
  label: string;
} {
  const trimmed = counselorName?.trim() ?? '';
  if (
    !trimmed ||
    /^your workforceap counselor/i.test(trimmed) ||
    /^our workforceap counselor/i.test(trimmed) ||
    /^workforceap (staff|counselor team|team)$/i.test(trimmed)
  ) {
    return { isTeam: true, label: TEAM_COUNSELOR_ATTRIBUTION };
  }
  return { isTeam: false, label: trimmed };
}
