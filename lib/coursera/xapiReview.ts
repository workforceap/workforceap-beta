import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';

export type XapiReview = {
  total: number;
  pending: number;
  processed: number;
  unknown: number;
  unresolvedCourse: number;
  unmatched: number;
  received: number;
  errors: number;
};

export function emptyXapiReview(): XapiReview {
  return { total: 0, pending: 0, processed: 0, unknown: 0, unresolvedCourse: 0, unmatched: 0, received: 0, errors: 0 };
}

/**
 * Event attribution and statement delivery are independent. Only an exact,
 * same-tenant statement for this actor can establish processing status.
 * A null organization filter is reserved for the inspector's super-admin view.
 */
export async function getXapiReview(email: string, organizationId: string | null): Promise<XapiReview> {
  const [counts] = await prisma.$transaction((tx) => tx.$queryRaw<Array<Record<keyof XapiReview, bigint>>>`
    SELECT COUNT(*) AS total,
           COUNT(*) FILTER (WHERE s.processed IS FALSE) AS pending,
           COUNT(*) FILTER (WHERE s.processed IS TRUE) AS processed,
           COUNT(*) FILTER (WHERE s.processed IS NULL) AS unknown,
           COUNT(*) FILTER (WHERE e.completion_status = 'unresolved_course') AS "unresolvedCourse",
           COUNT(*) FILTER (WHERE e.completion_status = 'unmatched') AS unmatched,
           COUNT(*) FILTER (WHERE e.completion_status = 'received') AS received,
           COUNT(*) FILTER (WHERE e.completion_status = 'error') AS errors
    FROM coursera_xapi_events e
    LEFT JOIN xapi_statements s
      ON s.statement_id = e.statement_id
     AND s.organization_id = e.organization_id
     -- Sentinel IDs are not tenants. Keep these events in the unknown bucket.
     AND LOWER(BTRIM(e.organization_id)) NOT IN ('', 'unknown')
     AND LOWER(BTRIM(e.organization_id)) NOT LIKE 'unresolved-%'
     AND LOWER(s.actor_email) = LOWER(e.actor_email)
    WHERE LOWER(e.actor_email) = ${email.trim().toLowerCase()}
      AND e.completion_status IN ('received', 'unresolved_course', 'unmatched', 'error')
      ${organizationId !== null ? Prisma.sql`AND e.organization_id = ${organizationId}` : Prisma.empty}
  `);
  const result = emptyXapiReview();
  for (const key of Object.keys(result) as (keyof XapiReview)[]) {
    result[key] = Number(counts?.[key] ?? 0);
  }
  return result;
}
