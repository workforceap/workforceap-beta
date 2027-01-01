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
  profile: CourseraConsentProfile;
  review: { wioaReviewStatus: string | null; lastStaffDecision: string | null };
}): boolean {
  if (input.primaryApproved) return true;
  if (!input.secondaryApproved || courseraApprovalBlockedByConsent(input.profile)) return false;
  const { wioaReviewStatus, lastStaffDecision } = input.review;
  const gate = isMemberWioaVerified({ wioaReviewStatus, lastStaffDecision });
  return gate.ok || gate.code !== 'WIOA_NOT_ELIGIBLE';
}
