import { isMemberWioaVerified } from '@/lib/platform/trainingEnrollmentGate';

/** Consent gates Coursera seat activation, never signup. */
export function courseraApprovalBlockedByConsent(
  profile: { isMinor: boolean; parentalConsentGiven: boolean } | null | undefined,
): boolean {
  return Boolean(profile?.isMinor && !profile.parentalConsentGiven);
}

export const MINOR_CONSENT_REQUIRED_MESSAGE =
  'Guardian consent is required before activating a Coursera seat for a minor.';

export type CourseraConsentProfile = {
  isMinor: boolean;
  parentalConsentGiven: boolean;
} | null | undefined;

/** Copying approval unlocks a seat. Moving an admin assignment is not fresh approval. */
export function nextCourseraEnrollmentApprovedForMerge(input: {
  primaryApproved: boolean;
  secondaryApproved: boolean;
  incomingAdminAssignment: boolean;
  profile: CourseraConsentProfile;
  review: { wioaReviewStatus: string | null; lastStaffDecision: string | null };
}): { approved: boolean; clearStamps: boolean } {
  const { wioaReviewStatus, lastStaffDecision } = input.review;
  const gate = isMemberWioaVerified({ wioaReviewStatus, lastStaffDecision });
  if (!gate.ok && gate.code === 'WIOA_NOT_ELIGIBLE') {
    // An incoming assignment would turn an existing approval into a WAP-165 override.
    return {
      approved: input.primaryApproved && !input.incomingAdminAssignment,
      clearStamps: input.incomingAdminAssignment,
    };
  }
  return {
    approved: input.primaryApproved || (input.secondaryApproved && !courseraApprovalBlockedByConsent(input.profile)),
    clearStamps: false,
  };
}
