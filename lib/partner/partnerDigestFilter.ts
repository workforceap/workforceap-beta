import type { Prisma } from '@prisma/client';

/**
 * A partner receives the weekly referral digest when `active: true` and at
 * least one notification preference remains enabled.
 */
export const PARTNER_DIGEST_NOTIFY_OR: Prisma.PartnerWhereInput[] = [
  { notifyOnEnrollment: true },
  { notifyOnCourse: true },
  { notifyOnCertified: true },
  { notifyOnPlaced: true },
];

export function isPartnerAllNotificationsDisabled(partner: {
  notifyOnEnrollment?: boolean;
  notifyOnCourse?: boolean;
  notifyOnCertified?: boolean;
  notifyOnPlaced?: boolean;
}): boolean {
  return (
    partner.notifyOnEnrollment === false &&
    partner.notifyOnCourse === false &&
    partner.notifyOnCertified === false &&
    partner.notifyOnPlaced === false
  );
}
