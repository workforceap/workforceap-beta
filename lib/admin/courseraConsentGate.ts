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

/**
 * Member merge ORs `courseraEnrollmentApproved` onto the survivor. That is a
 * seat unlock, so a minor without guardian consent does not inherit the
 * duplicate's approval. An already-approved survivor is left approved.
 */
export function nextCourseraEnrollmentApprovedForMerge(input: {
  primaryApproved: boolean;
  secondaryApproved: boolean;
  profile: CourseraConsentProfile;
}): boolean {
  if (input.primaryApproved) return true;
  if (!input.secondaryApproved) return false;
  if (courseraApprovalBlockedByConsent(input.profile)) return false;
  return true;
}
