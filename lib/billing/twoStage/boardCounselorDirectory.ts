import { J5_KIND, J6_KIND } from './constants';
import type { CaseSummaryDto, StageVersionView } from './dto';
import { formatBillingPhone } from './phone';

export type BillingCounselorEntry = {
  boardName: string;
  name: string;
  email: string;
  phone: string;
};

export type BillingBoardCounselorDirectory = {
  boards: string[];
  counselors: BillingCounselorEntry[];
};

type BillingBoardCounselorAdditions = {
  boards?: readonly string[];
  counselors?: ReadonlyArray<Partial<BillingCounselorEntry>>;
};

export const BILLING_BOARD_COUNSELOR_STORAGE_KEY = 'wap.billing.boardCounselorDirectory.v1';

export function billingDirectoryStorageKey(organizationId?: string | null): string {
  const orgScope = organizationId?.trim() || 'default';
  return `${BILLING_BOARD_COUNSELOR_STORAGE_KEY}:${orgScope}`;
}

const MAX_BOARD_LENGTH = 100;
const MAX_NAME_LENGTH = 90;
const MAX_EMAIL_LENGTH = 254;
const MAX_PHONE_LENGTH = 40;

/** Printable WinAnsi subset accepted by standard PDF Helvetica without replacement. */
const NOT_WIN_ANSI =
  /[^\x20-\x7e\u00a0-\u00ff\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]/u;

const CAPITAL_AREA_BOARD = 'Workforce Solutions Capital Area';
const RURAL_CAPITAL_AREA_BOARD = 'Workforce Solutions Rural Capital Area';

const BOARD_ALIASES: Readonly<Record<string, string>> = {
  'workforce solutions capital area': CAPITAL_AREA_BOARD,
  'wfs capital area': CAPITAL_AREA_BOARD,
  'workforce solutions - capital area': CAPITAL_AREA_BOARD,
  'workforce solutions-capital area': CAPITAL_AREA_BOARD,
  'workforce solutions rural capital area': RURAL_CAPITAL_AREA_BOARD,
  'wfs rural capital area': RURAL_CAPITAL_AREA_BOARD,
  'rural capital area': RURAL_CAPITAL_AREA_BOARD,
  'workforce solutions - rural capital area': RURAL_CAPITAL_AREA_BOARD,
  'workforce solutions-rural capital area': RURAL_CAPITAL_AREA_BOARD,
};

function collapseSpaces(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/gu, ' ').trim();
}

function isPrintableWithin(value: string, maxLength: number): boolean {
  return value.length <= maxLength && !NOT_WIN_ANSI.test(value);
}

export function canonicalizeBoardName(raw: string): string {
  const collapsed = collapseSpaces(raw);
  if (!collapsed) return '';
  const key = collapsed.toLowerCase();
  return BOARD_ALIASES[key] ?? collapsed;
}

export const EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY: BillingBoardCounselorDirectory = {
  boards: [],
  counselors: [],
};

export const DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY: BillingBoardCounselorDirectory = {
  boards: [CAPITAL_AREA_BOARD, RURAL_CAPITAL_AREA_BOARD],
  counselors: [
    {
      boardName: CAPITAL_AREA_BOARD,
      name: 'Anjelica Arias',
      email: 'Anjelica.Arias@WFSCapitalArea.com',
      phone: formatBillingPhone('(512) 597-7176'),
    },
    {
      boardName: CAPITAL_AREA_BOARD,
      name: 'Joe Garcia',
      email: 'Joe.Garcia@WFSCapitalArea.com',
      phone: formatBillingPhone('(512) 350-3711'),
    },
    {
      boardName: CAPITAL_AREA_BOARD,
      name: 'Makiya Battle',
      email: 'Makiya.Battle@WFSCapitalArea.com',
      phone: formatBillingPhone('(512) 597-7260'),
    },
    {
      boardName: CAPITAL_AREA_BOARD,
      name: 'Felicia Martin-Simmons',
      email: 'Felicia.Martin-Simmons@WFSCapitalArea.com',
      phone: formatBillingPhone('(512) 381-4246'),
    },
    {
      boardName: RURAL_CAPITAL_AREA_BOARD,
      name: 'Jamel McKnight',
      email: 'Jamel.McKnight@RuralCapital.net',
      phone: formatBillingPhone('(512) 244-2207'),
    },
  ],
};

function sanitizeCounselorEntry(raw: Partial<BillingCounselorEntry> | null | undefined): BillingCounselorEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const boardName = typeof raw.boardName === 'string' ? canonicalizeBoardName(raw.boardName) : '';
  const name = typeof raw.name === 'string' ? collapseSpaces(raw.name) : '';
  const email = typeof raw.email === 'string' ? raw.email.trim() : '';
  const phone = typeof raw.phone === 'string' ? formatBillingPhone(collapseSpaces(raw.phone)) : '';
  if (!name && !email) return null;
  if (
    !isPrintableWithin(boardName, MAX_BOARD_LENGTH) ||
    !isPrintableWithin(name, MAX_NAME_LENGTH) ||
    !isPrintableWithin(email, MAX_EMAIL_LENGTH) ||
    !isPrintableWithin(phone, MAX_PHONE_LENGTH)
  ) {
    return null;
  }
  return { boardName, name, email, phone };
}

function preservePreferredCase(prev: string, next: string): string {
  if (!next) return prev;
  if (!prev) return next;
  return prev.toLowerCase() === next.toLowerCase() ? prev : next;
}

export function mergeBillingDirectory(
  base: BillingBoardCounselorDirectory,
  additions?: BillingBoardCounselorAdditions | null,
): BillingBoardCounselorDirectory {
  const boardMap = new Map<string, string>();
  const addBoard = (rawBoard: unknown) => {
    if (typeof rawBoard !== 'string') return;
    const canonical = canonicalizeBoardName(rawBoard);
    if (!canonical || !isPrintableWithin(canonical, MAX_BOARD_LENGTH)) return;
    const key = canonical.toLowerCase();
    if (!boardMap.has(key)) boardMap.set(key, canonical);
  };

  for (const b of base?.boards ?? []) addBoard(b);
  for (const b of additions?.boards ?? []) addBoard(b);

  const counselors: BillingCounselorEntry[] = [];
  const upsertCounselor = (rawEntry: Partial<BillingCounselorEntry> | null | undefined) => {
    const entry = sanitizeCounselorEntry(rawEntry);
    if (!entry) return;
    if (entry.boardName) addBoard(entry.boardName);

    const boardLower = entry.boardName.toLowerCase();
    const emailLower = entry.email.toLowerCase();
    const nameLower = entry.name.toLowerCase();
    const identity = emailLower || nameLower;
    if (!identity) return;

    const existingIndex = counselors.findIndex((existing) => {
      const existingBoardLower = existing.boardName.toLowerCase();
      const boardCompatible =
        existingBoardLower === boardLower || !existingBoardLower || !boardLower;
      if (!boardCompatible) return false;
      const existingEmailLower = existing.email.toLowerCase();
      const existingNameLower = existing.name.toLowerCase();
      if (emailLower && existingEmailLower) return existingEmailLower === emailLower;
      if ((existingEmailLower || existingNameLower) === identity) return true;
      return Boolean(nameLower && existingNameLower && existingNameLower === nameLower);
    });

    if (existingIndex === -1) {
      const canonicalBoard = entry.boardName ? boardMap.get(boardLower) ?? entry.boardName : '';
      counselors.push({ ...entry, boardName: canonicalBoard });
      return;
    }

    const prev = counselors[existingIndex];
    const mergedBoardRaw = preservePreferredCase(prev.boardName, entry.boardName);
    const mergedBoard = mergedBoardRaw ? boardMap.get(mergedBoardRaw.toLowerCase()) ?? mergedBoardRaw : '';
    counselors[existingIndex] = {
      boardName: mergedBoard,
      name: preservePreferredCase(prev.name, entry.name),
      email: preservePreferredCase(prev.email, entry.email),
      phone: entry.phone || prev.phone,
    };
  };

  for (const c of base?.counselors ?? []) upsertCounselor(c);
  for (const c of additions?.counselors ?? []) upsertCounselor(c);

  for (const c of counselors) {
    if (c.boardName) addBoard(c.boardName);
  }

  return {
    boards: [...boardMap.values()],
    counselors,
  };
}

export function extractDirectoryFromStageContent(content: unknown): BillingBoardCounselorDirectory {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY;
  }
  const c = content as Record<string, unknown>;
  if (c.kind !== J5_KIND && c.kind !== J6_KIND) {
    return EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY;
  }
  const boardName = typeof c.boardName === 'string' ? canonicalizeBoardName(c.boardName) : '';
  const counselorObj =
    c.counselor && typeof c.counselor === 'object' && !Array.isArray(c.counselor)
      ? (c.counselor as Record<string, unknown>)
      : null;

  return mergeBillingDirectory(EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY, {
    boards: boardName ? [boardName] : [],
    counselors: counselorObj
      ? [
          {
            boardName,
            name: typeof counselorObj.name === 'string' ? counselorObj.name : '',
            email: typeof counselorObj.email === 'string' ? counselorObj.email : '',
            phone: typeof counselorObj.phone === 'string' ? counselorObj.phone : '',
          },
        ]
      : [],
  });
}

/**
 * Extracts `boardName` from a `BillingAttestation` (`kind = 'voucher_board_signed'`)
 * statement produced by `voucherBoardSignedStatement` in `./attestations.ts`.
 */
export function extractBoardFromVoucherAttestation(
  row: {
    statement?: string | null;
    voucherReference?: string | null;
    authorizedClassName?: string | null;
  } | null | undefined,
): string {
  const statement = row?.statement ?? '';
  if (!statement) return '';
  const ref = row?.voucherReference?.trim() ?? '';
  const cls = row?.authorizedClassName?.trim() ?? '';
  const prefix = ref && cls ? `I confirm that the uploaded file is voucher ${ref} for ${cls}, as signed by ` : null;
  const afterPrefix = prefix && statement.startsWith(prefix) ? statement.slice(prefix.length) : null;
  const candidate =
    afterPrefix !== null
      ? afterPrefix.match(/^(.+), received on [A-Za-z]+ \d{1,2}, \d{4}, and that /u)?.[1]
      : statement.match(/, as signed by (.+?), received on [A-Za-z]+ \d{1,2}, \d{4}, and that /u)?.[1];
  if (!candidate) return '';
  const canonical = canonicalizeBoardName(candidate);
  return canonical && isPrintableWithin(canonical, MAX_BOARD_LENGTH) ? canonical : '';
}

function counselorFromStageVersion(
  version: StageVersionView | null | undefined,
  boardName: string,
): Partial<BillingCounselorEntry> | null {
  const recipient = version?.recipients.find((r) => r.role === 'counselor');
  if (!recipient) return null;
  return {
    boardName,
    name: recipient.name,
    email: recipient.email,
    phone: recipient.phone ?? '',
  };
}

export function extractDirectoryFromCaseSummary(summary: CaseSummaryDto): BillingBoardCounselorDirectory {
  const quoteBoard = summary.j5Quote?.boardName ? canonicalizeBoardName(summary.j5Quote.boardName) : '';
  const j5Board =
    summary.j5.current && (summary.j5.current.status === 'signed' || summary.j5.current.status === 'sent')
      ? quoteBoard
      : '';
  const counselors: Partial<BillingCounselorEntry>[] = [];
  const fromJ5 = counselorFromStageVersion(summary.j5.current, j5Board);
  if (fromJ5) counselors.push(fromJ5);
  const fromJ6 = counselorFromStageVersion(summary.j6.current, quoteBoard);
  if (fromJ6) counselors.push(fromJ6);

  return mergeBillingDirectory(EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY, {
    boards: quoteBoard ? [quoteBoard] : [],
    counselors,
  });
}

export function counselorsForBoard(
  directory: BillingBoardCounselorDirectory,
  boardName: string | null | undefined,
): { matching: BillingCounselorEntry[]; others: BillingCounselorEntry[] } {
  const target = canonicalizeBoardName(boardName ?? '').toLowerCase();
  if (!target) {
    return { matching: [], others: [...directory.counselors] };
  }
  const matching: BillingCounselorEntry[] = [];
  const others: BillingCounselorEntry[] = [];
  for (const counselor of directory.counselors) {
    if (canonicalizeBoardName(counselor.boardName).toLowerCase() === target) {
      matching.push(counselor);
    } else {
      others.push(counselor);
    }
  }
  return { matching, others };
}

type CounselorLookupQuery =
  | string
  | {
      email?: string | null;
      name?: string | null;
      boardName?: string | null;
    }
  | null
  | undefined;

export function findMatchingCounselor(
  directory: BillingBoardCounselorDirectory,
  query: CounselorLookupQuery,
): BillingCounselorEntry | null {
  if (!query) return null;
  if (typeof query === 'string') {
    const trimmed = collapseSpaces(query);
    if (!trimmed) return null;
    return findMatchingCounselor(directory, { email: trimmed, name: trimmed });
  }
  const boardLower = canonicalizeBoardName(query.boardName ?? '').toLowerCase();
  const emailLower = (query.email ?? '').trim().toLowerCase();
  const nameLower = collapseSpaces(query.name ?? '').toLowerCase();

  if (emailLower) {
    if (boardLower) {
      const exactBoardEmail = directory.counselors.find(
        (c) => c.email.toLowerCase() === emailLower && canonicalizeBoardName(c.boardName).toLowerCase() === boardLower,
      );
      if (exactBoardEmail) return exactBoardEmail;
    }
    const byEmail = directory.counselors.find((c) => c.email.toLowerCase() === emailLower);
    if (byEmail) return byEmail;
  }

  if (nameLower) {
    if (boardLower) {
      const exactBoardName = directory.counselors.find(
        (c) => c.name.toLowerCase() === nameLower && canonicalizeBoardName(c.boardName).toLowerCase() === boardLower,
      );
      if (exactBoardName) return exactBoardName;
    }
    const byName = directory.counselors.find((c) => c.name.toLowerCase() === nameLower);
    if (byName) return byName;
  }

  return null;
}

function defaultBrowserStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredBillingDirectory(
  organizationId?: string | null,
  storage: Pick<Storage, 'getItem'> | null = defaultBrowserStorage(),
): BillingBoardCounselorDirectory {
  try {
    const raw = storage?.getItem(billingDirectoryStorageKey(organizationId));
    if (!raw) return EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY;
    }
    const obj = parsed as { boards?: unknown; counselors?: unknown };
    return mergeBillingDirectory(EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY, {
      boards: Array.isArray(obj.boards) ? obj.boards.filter((b): b is string => typeof b === 'string') : [],
      counselors: Array.isArray(obj.counselors)
        ? obj.counselors.filter((c): c is Partial<BillingCounselorEntry> => Boolean(c && typeof c === 'object'))
        : [],
    });
  } catch {
    return EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY;
  }
}

export function writeStoredBillingDirectory(
  directory: BillingBoardCounselorDirectory,
  organizationId?: string | null,
  storage: Pick<Storage, 'setItem'> | null = defaultBrowserStorage(),
): void {
  try {
    storage?.setItem(billingDirectoryStorageKey(organizationId), JSON.stringify(directory));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
