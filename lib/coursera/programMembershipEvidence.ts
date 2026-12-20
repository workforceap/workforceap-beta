import { getEnrollmentReports, type B4BEnrollmentReport, type B4BPageEnvelope, type B4BUser } from './b4bClient';
import { nextEnrollmentReportStart } from './enrollmentReportFields';

type Candidate = { userId: string; programId: string; roster: B4BUser };
type Evidence = 'confirmed' | 'conflict';
type Report = B4BEnrollmentReport & { isRemovedFromProgram?: boolean; removedFromProgram?: boolean };

const pageSize = 1000;
const maxPages = 10;
const budgetMs = 10_000;

// Opaque external IDs are case-sensitive. The Business client also uses email
// addresses as external IDs, including when the email field itself is blank.
function key(value?: string) {
  const id = value?.trim() ?? '';
  return id.includes('@') ? id.toLowerCase() : id;
}

function assessProgram(
  candidates: Candidate[], rows: Report[], evidence: Map<string, Evidence>,
) {
  const owners = new Map<string, Candidate>();
  for (const candidate of candidates) {
    for (const id of [key(candidate.roster.email), key(candidate.roster.externalId)]) {
      if (!id) continue;
      const prior = owners.get(id);
      if (prior && prior.userId !== candidate.userId) {
        evidence.set(prior.userId, 'conflict');
        evidence.set(candidate.userId, 'conflict');
      }
      owners.set(id, candidate);
    }
  }

  const active = new Set<string>();
  const inactive = new Set<string>();
  const uncertain = new Set<string>();
  for (const row of rows) {
    const email = key(row.email);
    const external = key(row.externalId);
    const owner = owners.get(email) ?? owners.get(external);
    if (!owner) continue;
    const { userId, roster } = owner;
    // If both identifiers were supplied they must agree, even when only one
    // is known locally. Never use a report for somebody else's roster entry.
    if ((email && email !== (key(roster.email) || key(roster.externalId))) ||
        (external && external !== (key(roster.externalId) || key(roster.email)))) {
      evidence.set(userId, 'conflict');
      const other = owners.get(external);
      if (other) evidence.set(other.userId, 'conflict');
      continue;
    }
    const state = row.membershipState?.trim().toUpperCase() ?? '';
    if (row.isRemovedFromProgram || row.removedFromProgram) evidence.set(userId, 'conflict');
    else if (state === 'MEMBER' || state === 'ACTIVE') active.add(userId);
    else if (state) inactive.add(userId);
    else uncertain.add(userId);
  }
  for (const userId of active) {
    if (inactive.has(userId)) evidence.set(userId, 'conflict');
    if (!uncertain.has(userId) && !evidence.has(userId)) evidence.set(userId, 'confirmed');
  }
}

function validReport(row: Report, programId: string) {
  return row && row.programId === programId &&
    [row.email, row.externalId, row.membershipState, row.id].every((v) => v == null || typeof v === 'string') &&
    [row.isRemovedFromProgram, row.removedFromProgram].every((v) => v == null || typeof v === 'boolean') &&
    (key(row.email) || key(row.externalId));
}

/**
 * Supplement a complete, identity-resolved roster when /users omits state.
 * Read a program once for the batch. Never confirm from an incomplete scan:
 * a later enrollment can contain a removal or a conflicting identity.
 */
export async function loadProgramMembershipEvidence(
  candidates: Candidate[], signal: AbortSignal,
): Promise<Map<string, Evidence>> {
  const evidence = new Map<string, Evidence>();
  const programs = new Map<string, Candidate[]>();
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const { userId, programId, roster } = candidate;
    if (!programId.trim() || !userId.trim() || roster.membershipState?.trim() ||
        !roster.membershipProgramIds?.includes(programId) || !(key(roster.email) || key(roster.externalId))) continue;
    if (seen.has(userId)) evidence.set(userId, 'conflict');
    seen.add(userId);
    const group = programs.get(programId) ?? [];
    group.push(candidate);
    programs.set(programId, group);
  }
  if (!programs.size || signal.aborted) return new Map();

  // The B4B client has its own per-attempt timeout; this one bounds the entire
  // batch, including retries and a stalled final page.
  const deadline = Date.now() + budgetMs;
  let stop: () => void;
  const stopped = new Promise<null>((resolve) => { stop = () => resolve(null); });
  const timer = setTimeout(stop!, budgetMs);
  signal.addEventListener('abort', stop!, { once: true });
  try {
    let remaining = maxPages;
    for (const [programId, group] of programs) {
      const rows: Report[] = [];
      const ids = new Set<string>();
      let total: number | undefined;
      let start: number | null = 0;
      let promisedPage = false;
      while (start !== null) {
        if (signal.aborted || Date.now() >= deadline || remaining-- <= 0) return evidence;
        const page: B4BPageEnvelope<Report> | null = await Promise.race([
          getEnrollmentReports({ byProgramId: true, programId, start, limit: pageSize }), stopped,
        ]);
        if (!page || signal.aborted || Date.now() >= deadline) return evidence;
        const { elements, paging }: B4BPageEnvelope<Report> = page;
        if (!Array.isArray(elements) || elements.length > pageSize || (promisedPage && !elements.length) ||
            !paging || typeof paging !== 'object' || Array.isArray(paging) ||
            (total !== undefined && paging.total !== total)) return evidence;
        total = paging.total;
        const end: number = start + elements.length;
        if (total !== undefined && (!Number.isSafeInteger(total) || end > total ||
            (end === total && paging.next != null))) return evidence;
        for (const row of elements) {
          if (!validReport(row, programId)) return evidence;
          // A repeated page can satisfy the reported total while hiding a removal.
          // Report IDs are optional; identify the same learner/course evidence
          // independently of field order and changing progress metadata.
          const id = row.id?.trim() ? 'id:' + row.id.trim() : JSON.stringify([
            key(row.email), key(row.externalId), row.contentId, row.contentType, row.collectionId,
            row.membershipState?.trim().toUpperCase(), Boolean(row.isRemovedFromProgram || row.removedFromProgram),
          ]);
          if (ids.has(id)) return evidence;
          ids.add(id);
          rows.push(row);
        }
        promisedPage = paging.next != null;
        start = nextEnrollmentReportStart({ start, batchLength: elements.length, limit: pageSize, total, next: paging.next });
        if (start !== null && (start !== end || !elements.length)) return evidence;
      }
      assessProgram(group, rows, evidence);
    }
  } catch {
    // Optional evidence unavailable. Keep only previously completed programs.
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop!);
  }
  return evidence;
}
