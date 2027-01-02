/**
 * Versioned facts for staff review only. No member state or registration writes.
 * Keep each observation date tied to its own vendor evidence; see
 * docs/innovation/credential-lifecycle.md for the review protocol.
 */
type Exam = {
  code: string;
  title: string;
  launched: string | null;
  verifiedOn: string;
  sources: readonly [string, ...string[]];
  /** First day WAP should withhold new guidance, or null if no exact cutoff was published. */
  stopOn: Readonly<Record<string, string | null>>;
  review?: string;
};

const comptia = 'https://www.comptia.org/en-us/certifications/';
const exams: readonly Exam[] = [
  {
    code: 'CS0-003', title: 'CompTIA CySA+ V3', launched: '2023-06-06', verifiedOn: '2026-12-28',
    sources: [comptia + 'cybersecurity-analyst/v3/'],
    stopOn: { en: '2026-12-22', ja: '2027-03-23', pt: '2027-03-23', es: '2027-03-23' },
    review: 'Review CS0-004 separately; do not substitute it for entry-level training.',
  },
  {
    code: 'CS0-004', title: 'CompTIA CySA+ V4', launched: '2026-06-23', verifiedOn: '2026-12-28',
    sources: [comptia + 'cybersecurity-analyst/v4/'],
    stopOn: { en: null, ja: null, pt: null, es: null },
  },
  {
    code: 'SY0-701', title: 'CompTIA Security+ V7', launched: '2023-11-07', verifiedOn: '2026-12-28',
    sources: [comptia + 'security/v7/'],
    stopOn: { en: '2027-06-11', ja: '2027-08-13', pt: '2027-08-13', es: '2027-08-13', th: '2027-08-13' },
    review: 'Review SY0-801 objectives, training, assessments and vouchers before switching.',
  },
  {
    code: 'SY0-801', title: 'CompTIA Security+ V8', launched: '2026-11-17', verifiedOn: '2026-12-28',
    sources: [comptia + 'security/v8/'], stopOn: { en: null },
  },
  {
    code: 'N10-009', title: 'CompTIA Network+ V9', launched: '2024-06-20', verifiedOn: '2026-12-28',
    sources: [comptia + 'network/'], stopOn: { en: null, de: null, ja: null, pt: null, es: null },
    review: '2027 is an estimate, not a confirmed retirement date.',
  },
  {
    code: 'FC0-U71', title: 'CompTIA Tech+', launched: '2024-07-16', verifiedOn: '2026-12-28',
    sources: [comptia + 'tech/'], stopOn: { en: null, ja: null },
    review: 'Confirm exact Tech+ variant; FC0-U71-CE is a separate offering.',
  },
  {
    code: '220-1201', title: 'CompTIA A+ Core 1 V15', launched: '2025-03-25', verifiedOn: '2026-12-28',
    sources: [comptia + 'a/core-1-v15/'], stopOn: { en: null, de: null, ja: null },
    review: 'Pair only with Core 2 from the same version.',
  },
  {
    code: '220-1202', title: 'CompTIA A+ Core 2 V15', launched: '2025-03-25', verifiedOn: '2026-12-28',
    sources: [comptia + 'a/core-2-v15/'], stopOn: { en: null, de: null, ja: null },
    review: 'Pair only with Core 1 from the same version.',
  },
  {
    code: 'AIF-C01', title: 'AWS Certified AI Practitioner', launched: null, verifiedOn: '2026-12-28',
    sources: [
      'https://aws.amazon.com/certification/certified-ai-practitioner/',
      'https://docs.aws.amazon.com/aws-certification/latest/ai-practitioner-01/ai-practitioner-01.html',
    ],
    // AWS says "after October 15", not "on October 15".
    stopOn: { en: null, de: '2026-10-16', it: '2026-10-16', ar: null, 'fr-FR': null, ja: null,
      ko: null, 'pt-BR': null, 'es-419': null, 'es-ES': null, 'zh-Hans': null, 'zh-Hant': null },
  },
];

export type ExamCheck = {
  code: string;
  status: 'stop' | 'review' | 'listed';
  reason: string;
  exam?: Exam;
  stopOn?: string | null;
  reviewSource?: string;
};

// Normalize copied typography before matching either separator, including the CE suffix.
const codePattern = /\b(CS0|SY0|N10|220|FC0|AIF)\s*-?\s*(\d{3,4}|[A-Z]\d{2})(?:\s*-?\s*(CE))?\b/gi;
function normalizeDashes(value: string): string {
  return value.replace(/[\u00ad\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-');
}

function canonicalCode(match: RegExpMatchArray): string {
  return (match[1] + '-' + match[2] + (match[3] ? '-CE' : '')).toUpperCase();
}

/** Calendar dates in the exam location, never converted to the machine's time zone. */
export function checkExam(code: string, language: string, date: string): ExamCheck {
  const day = Date.parse(date + 'T00:00:00Z');
  if (date.startsWith('0000-') || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) {
    throw new Error('Use a real appointment date (YYYY-MM-DD).');
  }
  const locale = new Intl.Locale(language);
  const lookup = normalizeDashes(code.trim().toUpperCase());
  const [match] = lookup.matchAll(codePattern);
  const key = match?.[0] === lookup ? canonicalCode(match) : lookup;
  const exam = exams.find((entry) => entry.code === key);
  if (key === 'ITF+') {
    return { code: key, status: 'review', reason: 'Check ITF+ descriptions against Tech+ titles with the syllabus owner.',
      reviewSource: 'https://www.comptia.org/en-us/blog/comptia-tech-vs-comptia-itf-whats-the-difference/' };
  }
  if (!exam) {
    return { code: key, status: 'review', reason: 'Confirm the exact exam version and vendor source.' };
  }
  const stopOn = Object.hasOwn(exam.stopOn, locale.baseName)
    ? exam.stopOn[locale.baseName] : exam.stopOn[locale.language];
  const details = { code: key, exam, stopOn };
  if (stopOn === undefined) {
    return { ...details, status: 'review', reason: 'No verified offering in this language.' };
  }
  if (stopOn && date >= stopOn) {
    return { ...details, status: 'stop', reason: 'Retirement cutoff reached for this language.' };
  }
  if (exam.launched && date < exam.launched) {
    return { ...details, status: 'stop', reason: 'Before the exam launch.' };
  }
  if ((!exam.launched && date < exam.verifiedOn) || day - Date.parse(exam.verifiedOn) > 90 * 86_400_000) {
    return { ...details, status: 'review', reason: 'Recheck the vendor for this appointment date.' };
  }
  return { ...details, status: 'listed', reason: 'No confirmed cutoff reached. Staff confirmation still required.' };
}

// Match known series, including out-of-registry versions. Never infer a code from a name alone.
export function examReferences(text: string): string[] {
  const found = new Set<string>();
  for (const match of normalizeDashes(text).matchAll(codePattern)) found.add(canonicalCode(match));
  for (const match of text.matchAll(/\b(?:ITF|CySA|Tech)\+/gi)) found.add(match[0].toUpperCase());
  return [...found];
}
