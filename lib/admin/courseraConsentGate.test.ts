import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  courseraApprovalBlockedByConsent,
  nextCourseraEnrollmentApprovedForMerge,
} from './courseraConsentGate';

describe('courseraApprovalBlockedByConsent', () => {
  it('blocks a minor without guardian consent', () => {
    assert.equal(
      courseraApprovalBlockedByConsent({ isMinor: true, parentalConsentGiven: false }),
      true,
    );
  });

  it('allows a minor with consent on file', () => {
    assert.equal(
      courseraApprovalBlockedByConsent({ isMinor: true, parentalConsentGiven: true }),
      false,
    );
  });

  it('allows an adult even without a consent flag', () => {
    assert.equal(
      courseraApprovalBlockedByConsent({ isMinor: false, parentalConsentGiven: false }),
      false,
    );
  });

  it('allows a missing profile (legacy adult path)', () => {
    assert.equal(courseraApprovalBlockedByConsent(null), false);
  });
});

describe('nextCourseraEnrollmentApprovedForMerge', () => {
  const minorWithoutConsent = { isMinor: true, parentalConsentGiven: false };
  const minorWithConsent = { isMinor: true, parentalConsentGiven: true };

  it('does not copy a duplicate approval onto a minor without consent', () => {
    assert.equal(
      nextCourseraEnrollmentApprovedForMerge({
        review: { wioaReviewStatus: null, lastStaffDecision: null },
        incomingAdminAssignment: false, primaryApproved: false,
        secondaryApproved: true,
        profile: minorWithoutConsent,
      }).approved,
      false,
    );
  });

  it('distinguishes an outstanding refusal from a request for more information after resubmission', () => {
    const pending = (lastStaffDecision: string) => nextCourseraEnrollmentApprovedForMerge({
      incomingAdminAssignment: false, primaryApproved: false,
      secondaryApproved: true,
      profile: minorWithConsent,
      review: { wioaReviewStatus: 'pending', lastStaffDecision },
    }).approved;
    assert.equal(pending('not_eligible'), false);
    assert.equal(pending('needs_info'), true);
  });

  it('clears approval stamps only for an incoming admin assignment under a blocking review', () => {
    const decision = (incomingAdminAssignment: boolean, primaryApproved: boolean, lastStaffDecision: string) =>
      nextCourseraEnrollmentApprovedForMerge({
        incomingAdminAssignment, primaryApproved, secondaryApproved: false, profile: null,
        review: { wioaReviewStatus: 'pending', lastStaffDecision },
      });
    assert.deepEqual(decision(true, true, 'not_eligible'), { approved: false, clearStamps: true });
    assert.deepEqual(decision(true, false, 'not_eligible'), { approved: false, clearStamps: true });
    assert.deepEqual(decision(false, true, 'not_eligible'), { approved: true, clearStamps: false });
    assert.deepEqual(decision(true, true, 'needs_info'), { approved: true, clearStamps: false });
  });

  it('copies a duplicate approval onto a consented minor', () => {
    assert.equal(
      nextCourseraEnrollmentApprovedForMerge({
        review: { wioaReviewStatus: null, lastStaffDecision: null },
        incomingAdminAssignment: false, primaryApproved: false,
        secondaryApproved: true,
        profile: minorWithConsent,
      }).approved,
      true,
    );
  });

  it('leaves an already-approved survivor approved', () => {
    assert.equal(
      nextCourseraEnrollmentApprovedForMerge({
        review: { wioaReviewStatus: null, lastStaffDecision: null },
        incomingAdminAssignment: false, primaryApproved: true,
        secondaryApproved: false,
        profile: minorWithoutConsent,
      }).approved,
      true,
    );
  });

  it('copies a duplicate approval onto a missing profile', () => {
    assert.equal(
      nextCourseraEnrollmentApprovedForMerge({
        review: { wioaReviewStatus: null, lastStaffDecision: null },
        incomingAdminAssignment: false, primaryApproved: false,
        secondaryApproved: true,
        profile: null,
      }).approved,
      true,
    );
  });

  it('copies a duplicate approval onto an adult', () => {
    assert.equal(
      nextCourseraEnrollmentApprovedForMerge({
        review: { wioaReviewStatus: null, lastStaffDecision: null },
        incomingAdminAssignment: false, primaryApproved: false,
        secondaryApproved: true,
        profile: { isMinor: false, parentalConsentGiven: false },
      }).approved,
      true,
    );
  });
});
