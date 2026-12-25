'use server';

import { prisma } from '@/lib/db/prisma';
import { defaultOnboardingWindowEnd } from '@/lib/placement/defaultOnboardingWindow';
import { getUser } from '@/lib/auth/server';
import { withUserGuc } from '@/lib/db/withRequestGuc';
import { revalidatePath } from 'next/cache';
import { recordPartnerWorkflowEvent } from '@/lib/portal/workflowEvents';
import { persistEvent } from '@/lib/events/track';
import { recordApplicationStatusChange } from '@/lib/member/applicationStatusEvent';
import {
  recordPlacementFromApplication,
  type RecordPlacementOutcome,
} from '@/lib/placement/recordPlacementFromApplication';
import { captureApiError } from '@/lib/observability/captureApiError';
import { PARTNER_PLACEMENT_LABELS } from '@/lib/partner/partnerVisibleEvents';
import { partnerDataAccess, partnerMayViewMember } from '@/lib/partner/dataAccess';

export type ConfirmPlacementResult = {
  /**
   * What happened to the member's PlacementRecord: 'created' (first
   * confirmation), 'corroborated' (the employer's hire confirmed on the same
   * row), 'unchanged' (this role is already on record, nothing re-sent),
   * 'reported_to_staff' (a placement is on file that this role does not match,
   * because it ended or names another employer; it was left alone and staff
   * were told), or 'failed' (the record write threw; the claim event still
   * carries the report for staff review). The strip reads this to tell the
   * member the truth for their case.
   */
  placementOutcome: RecordPlacementOutcome | 'failed';
};

/** What the claim event note and the partner event detail say, per outcome. */
const OUTCOME_NOTE: Record<RecordPlacementOutcome | 'failed', string> = {
  created:
    'Member self-reported offer acceptance. Recorded as a member-reported placement; start date and wage stay unverified until staff review.',
  corroborated:
    'Member self-reported offer acceptance. Recorded as a member-reported placement; start date and wage stay unverified until staff review.',
  reported_to_staff:
    'Member self-reported offer acceptance of a role that differs from the placement on file. Nothing was recorded automatically; staff were notified to update the placement record.',
  unchanged:
    'Member confirmed a role that is already on their placement record. Nothing new was recorded.',
  failed:
    'Member self-reported offer acceptance. The placement could not be recorded automatically and needs staff review.',
};

const OUTCOME_PARTNER_DETAIL: Record<RecordPlacementOutcome | 'failed', string> = {
  created:
    'Member self-reported an accepted role. Recorded as a member-reported placement; WorkforceAP still verifies start date and wage before it is finalized.',
  corroborated:
    'Member self-reported an accepted role. Recorded as a member-reported placement; WorkforceAP still verifies start date and wage before it is finalized.',
  reported_to_staff:
    'Member reported an accepted role that differs from the placement on file. Nothing was recorded automatically; WorkforceAP staff were notified.',
  unchanged: 'Member confirmed a role already on their placement record.',
  failed:
    'Member self-reported an accepted role. The placement could not be recorded automatically and needs WorkforceAP staff review.',
};

export async function confirmPlacement(jobApplicationId: string): Promise<ConfirmPlacementResult> {
  const user = await getUser();
  if (!user) throw new Error('Unauthorized');

  let placementOutcome: RecordPlacementOutcome | 'failed' = 'failed';
  let placementRecordId: string | null = null;

  await withUserGuc(user, async () => {
    const application = await prisma.jobApplication.findUnique({
      where: { id: jobApplicationId },
    });

    if (!application || application.userId !== user.id) {
      throw new Error('Application not found');
    }

    if (application.status !== 'OFFER' && application.status !== 'ACCEPTED') {
      throw new Error('Only offer or accepted applications can be confirmed as a placement');
    }

    const now = new Date();

    // Update the job application status so the confirmation strip stops showing
    await prisma.jobApplication.update({
      where: { id: jobApplicationId },
      data: { status: 'ACCEPTED', updatedAt: now },
    });

    // Stand up the PlacementRecord the same way an employer marking the
    // application hired does (lib/employer/applicationStatusEffects.ts), so a
    // self-reported hire reaches the retention check-ins, the First 90 Days
    // card and the placement counts instead of stopping at an event. The row
    // is member-reported and `startDateVerified: false` until a counselor
    // confirms start date and wage; one row per member, so a second
    // confirmation or a later employer 'hired' lands on this same row.
    // Fail-soft like the employer path: the status update above has already
    // committed, and the claim event below must still be written.
    try {
      const recorded = await recordPlacementFromApplication({
        userId: user.id,
        employerName: application.company,
        jobTitle: application.role,
        source: 'member_self_report',
        applicationId: application.id,
        actorUserId: user.id,
        now,
      });
      placementOutcome = recorded.outcome;
      placementRecordId = recorded.placement.id;
    } catch (err) {
      captureApiError(err, {
        route: 'dashboard/confirmPlacement',
        extra: { userId: user.id, applicationId: application.id, stage: 'member-placement-record' },
      });
    }

    await persistEvent({
      userId: user.id,
      eventName: 'placement_confirmation_submitted',
      // 'JobApplication' here and 'job_application' on the status event below
      // are the same row spelled two ways. Neither is changed: each matches the
      // rows its own event has already written (this one since it shipped, the
      // status event since `/api/member/job-applications/[id]`), so
      // normalising either would make new rows disagree with that event's
      // history. Worth settling repo-wide with a backfill, not here.
      entityType: 'JobApplication',
      entityId: application.id,
      metadata: {
        company: application.company,
        role: application.role,
        confirmedAt: now.toISOString(),
        pendingReview: true,
        placementOutcome,
        placementRecordId,
        note: OUTCOME_NOTE[placementOutcome],
      },
      sourcePage: '/dashboard',
    }, prisma);

    const referral = await prisma.partnerReferral.findFirst({
      where: { memberId: user.id },
      select: {
        partnerId: true,
        partner: { select: { partnerType: true } },
        member: { select: { profile: { select: { isMinor: true, dob: true, ferpaConsentGiven: true } } } },
      },
    });

    // The partner timeline names the actor, and the actor here is the member.
    // A member hidden from this partner (a minor without FERPA consent under a
    // non-school partner, lib/partner/dataAccess.ts) must not appear there, so
    // no partner event is written for them at all.
    if (
      referral?.partnerId &&
      partnerMayViewMember(partnerDataAccess(referral.partner), referral.member?.profile)
    ) {
      await recordPartnerWorkflowEvent({
        partnerId: referral.partnerId,
        actorUserId: user.id,
        kind: 'placement_confirmation_submitted',
        headline: PARTNER_PLACEMENT_LABELS.pendingVerification,
        detail: OUTCOME_PARTNER_DETAIL[placementOutcome],
        entityType: 'JobApplication',
        entityId: application.id,
      });
    }

    // Forcing the row to ACCEPTED is a status change like any other, and
    // `placement_confirmation_submitted` above records the placement claim,
    // not the transition — so the activity log had no record that the
    // application moved. No-ops when the row was already ACCEPTED.
    //
    // LAST, and best-effort, deliberately. `withUserGuc` is AsyncLocalStorage,
    // not a transaction: the status update at the top has already committed by
    // the time anything here runs, so a throw cannot roll it back — it can only
    // destroy the work that has not happened yet. Written earlier with the
    // durable writer, a failed status log left the row ACCEPTED while losing
    // the placement event, the partner notification and every revalidation
    // below, on the highest-value action in the product. Nothing may depend on
    // this line, so it goes at the end and swallows its own errors, exactly
    // like the other two callers.
    await recordApplicationStatusChange({
      userId: user.id,
      applicationId: application.id,
      previousStatus: application.status,
      nextStatus: 'ACCEPTED',
      sourcePage: '/dashboard',
    });
  });

  revalidatePath('/dashboard');
  revalidatePath('/admin');
  revalidatePath('/admin/placements');
  revalidatePath('/counselor/placements');
  revalidatePath(`/admin/members/${user.id}`);
  revalidatePath('/partner');
  revalidatePath('/partner/attention');
  revalidatePath('/partner/outcomes');

  return { placementOutcome };
}
