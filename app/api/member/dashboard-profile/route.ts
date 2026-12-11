import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { z } from 'zod';

import { invalidateMemberState } from '@/lib/member/getMemberState';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { isValidPostalCode } from '@/lib/validation/postalCode';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';
import { assertPublicHttpUrl, UnsafeUrlError } from '@/lib/http/safeOutboundFetch';

const LINKEDIN_URL_MAX_LENGTH = 300;

/**
 * `Profile.profileLinkedin` is rendered as an `<a href>` on admin and employer
 * pages. Same rule as /api/member/linkedin-enrich and the admin edit-profile
 * route: an https URL on linkedin.com (or a subdomain), no userinfo, stored in
 * canonical form. Blank or null clears it.
 */
const profileLinkedinSchema = z
  .string()
  .nullable()
  .transform((value, ctx): string | null => {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const invalid = () => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide a valid LinkedIn profile URL' });
      return z.NEVER;
    };
    if (trimmed.length > LINKEDIN_URL_MAX_LENGTH) return invalid();
    let canonical: string;
    try {
      const parsed = assertPublicHttpUrl(trimmed, { httpsOnly: true, allowHosts: ['linkedin.com'] });
      if (parsed.username || parsed.password) return invalid();
      canonical = parsed.toString();
    } catch (err) {
      if (err instanceof UnsafeUrlError) return invalid();
      throw err;
    }
    return canonical.length > LINKEDIN_URL_MAX_LENGTH ? invalid() : canonical;
  });

const VALID_BARRIER_TYPES = [
  'justice_involved',
  'employment_gap',
  'limited_work_history',
  'disability',
  'housing_instability',
  'domestic_violence',
  'homelessness',
  'substance_recovery',
  'other',
] as const;

const VALID_EMPLOYMENT_STATUS_AT_ENROLL = [
  'employed_full_time',
  'employed_part_time',
  'unemployed',
  'underemployed',
  'not_looking',
] as const;

const updateSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1, 'Last name is required.').max(100),
  phone: z
    .string()
    .max(50)
    .nullable()
    .refine((value) => !value || value.replace(/\D/g, '').length >= 10, 'Use a phone number with at least 10 digits.'),
  address: z.string().max(500).nullable().refine((value) => !value || value.trim().length >= 5, 'Enter a street address.'),
  city: z.string().max(100).optional().nullable(),
  state: z.string().max(50).optional().nullable(),
  zip: z
    .string()
    .max(20)
    .optional()
    .nullable()
    .refine((value) => !value || isValidPostalCode(value), 'Enter a valid ZIP or postal code.'),
  linkedin: profileLinkedinSchema,
  bio: z.string().max(2000).nullable(),
  financialAidInterest: z.boolean().optional(),
  referralSource: z.string().max(200).optional().nullable(),
  hasEmploymentBarrier: z.boolean().optional(),
  barrierTypes: z.array(z.enum(VALID_BARRIER_TYPES)).optional(),
  employmentStatusAtEnroll: z.enum(VALID_EMPLOYMENT_STATUS_AT_ENROLL).optional().nullable(),
});export const PATCH = withApiGuc(async (request: Request) => {
  try {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Validation failed' }, { status: 400 });
  }

  const {
    firstName,
    lastName,
    phone,
    address,
    city,
    state,
    zip,
    linkedin,
    bio,
    financialAidInterest,
    referralSource,
    hasEmploymentBarrier,
    barrierTypes,
    employmentStatusAtEnroll,
  } = parsed.data;
  const fullName = `${firstName.trim()} ${lastName.trim()}`.trim();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { fullName, phone: phone || null },
    });
    await tx.profile.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        profilePhone: phone || null,
        profileAddress: address || null,
        city: city?.trim() || null,
        state: state?.trim() || null,
        zip: zip?.trim() || null,
        profileLinkedin: linkedin,
        profileBio: bio || null,
        ...(financialAidInterest !== undefined ? { financialAidInterest } : {}),
        ...(referralSource !== undefined ? { referralSource: referralSource?.trim() || null } : {}),
        ...(hasEmploymentBarrier !== undefined ? { hasEmploymentBarrier } : {}),
        ...(barrierTypes !== undefined ? { barrierTypes } : {}),
        ...(employmentStatusAtEnroll !== undefined ? { employmentStatusAtEnroll: employmentStatusAtEnroll ?? null } : {}),
      },
      update: {
        profilePhone: phone || null,
        profileAddress: address || null,
        ...(city !== undefined ? { city: city?.trim() || null } : {}),
        ...(state !== undefined ? { state: state?.trim() || null } : {}),
        ...(zip !== undefined ? { zip: zip?.trim() || null } : {}),
        profileLinkedin: linkedin,
        profileBio: bio || null,
        ...(financialAidInterest !== undefined ? { financialAidInterest } : {}),
        ...(referralSource !== undefined ? { referralSource: referralSource?.trim() || null } : {}),
        ...(hasEmploymentBarrier !== undefined ? { hasEmploymentBarrier } : {}),
        ...(barrierTypes !== undefined ? { barrierTypes } : {}),
        ...(employmentStatusAtEnroll !== undefined ? { employmentStatusAtEnroll: employmentStatusAtEnroll ?? null } : {}),
      },
    });
  });

  // Invalidate cached member state so dashboard reflects changes immediately
  await invalidateMemberState(user.id);

  auditLog({ actorUserId: user.id, action: 'member.dashboardProfile.update', targetType: 'DashboardProfile', targetId: user.id }).catch(() => {});
  logAuditEvent({ user: { id: user.id, role: 'member' }, verb: 'update', object: { type: 'DashboardProfile', id: user.id }, result: { success: true } }).catch(() => {});
  return NextResponse.json({ ok: true });

  } catch (error) {
    console.error('/member/dashboard-profile error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});

