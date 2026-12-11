import 'server-only';

import type { User } from '@supabase/supabase-js';
import { withUserGuc } from '@/lib/db/withRequestGuc';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { envGates } from './api/gates';
import {
  DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  extractBoardFromVoucherAttestation,
  extractDirectoryFromStageContent,
  mergeBillingDirectory,
  type BillingBoardCounselorDirectory,
} from './boardCounselorDirectory';

const HISTORICAL_STAGE_RECORD_CAP = 300;
const HISTORICAL_VOUCHER_ATTESTATION_CAP = 200;

export async function loadBoardCounselorDirectory(
  organizationId: string,
  user: User,
): Promise<BillingBoardCounselorDirectory> {
  if (!organizationId?.trim() || !envGates().migration.enabled) {
    return DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY;
  }
  try {
    return await withUserGuc(
      user,
      () =>
        withTenantScope(organizationId, async (db) => {
          const [records, voucherAttestations] = await Promise.all([
            db.billingStageRecord.findMany({
              where: {
                organizationId,
                status: { in: ['draft', 'signed', 'sent'] },
              },
              orderBy: { createdAt: 'desc' },
              take: HISTORICAL_STAGE_RECORD_CAP,
              select: { content: true },
            }),
            db.billingAttestation.findMany({
              where: {
                organizationId,
                kind: 'voucher_board_signed',
              },
              orderBy: { attestedAt: 'desc' },
              take: HISTORICAL_VOUCHER_ATTESTATION_CAP,
              select: {
                statement: true,
                voucherReference: true,
                authorizedClassName: true,
              },
            }),
          ]);

          let directory = DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY;
          for (const voucher of [...voucherAttestations].reverse()) {
            const boardName = extractBoardFromVoucherAttestation(voucher);
            if (boardName) {
              directory = mergeBillingDirectory(directory, { boards: [boardName] });
            }
          }
          for (const row of [...records].reverse()) {
            directory = mergeBillingDirectory(directory, extractDirectoryFromStageContent(row.content));
          }
          return directory;
        }),
      { orgId: organizationId, profileRole: 'admin' },
    );
  } catch {
    return DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY;
  }
}
