import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getUser } from '@/lib/auth/server';
import { getPartnerForUser } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';

import { withApiGuc } from '@/lib/db/withRequestGuc';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';

const schema = z.object({
  name: z.string().min(1).max(200),
  organizationType: z.string().max(100).optional().nullable(),
  contactName: z.string().max(200).optional().nullable(),
  contactPhone: z
    .string()
    .max(50)
    // No overlapping quantifiers: the class already consumes the spaces before "x"/"ext",
    // so this stays linear even on oversized input (zod still runs .regex after .max fails).
    .regex(/^[\d\s\-().+]*(?:(?:x|ext\.?)\s*\d+)?$/i, 'Please enter a valid phone number')
    .optional()
    .nullable(),
});export const PATCH = withApiGuc(async (request: NextRequest) => {
  try {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const ctx = await getPartnerForUser(user.id);
  if (!ctx) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Validation failed' }, { status: 400 });
  }

  const { name, organizationType, contactName, contactPhone } = parsed.data;

  await prisma.$transaction((tx) => tx.partner.update({
    where: { id: ctx.partnerId },
    data: {
      name: name.trim(),
      organizationType: organizationType?.trim() || null,
      contactName: contactName?.trim() || null,
      contactPhone: contactPhone?.trim() || null,
    },
  }));

  auditLog({ actorUserId: user.id, action: 'partner_onboarding_profile_updated', targetType: 'User', targetId: user.id, metadata: { partnerId: ctx.partnerId, name: name.trim() } }).catch(() => {});
  logAuditEvent({ user: { id: user.id, role: 'partner' }, verb: 'updated', object: { type: 'PartnerOnboardingProfile', id: ctx.partnerId }, result: { success: true } }).catch(() => {});

  return NextResponse.json({ ok: true });

  } catch (error) {
    console.error('/partner/onboarding-profile error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});

