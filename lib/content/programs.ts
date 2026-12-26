/**
 * App-side program list for enrollment, dashboard training, and curriculum
 * versioning. Not the only catalog: marketing/src/data/programs.ts feeds the
 * public/TWC hours list; OrganizationProgramCatalog gates tenant enrollability;
 * Prisma Course / B4B lists are runtime course evidence. See
 * docs/knowledge-base/architecture.md (redundant sources).
 * Icons are Lucide icon names — rendered by components that import from lucide-react.
 */

import {
  DISCOVERED_COURSERA_PROGRAMS,
  type CourseraDiscoveredCourse,
} from '@/lib/content/courseraDiscoveredCatalog';
import { getCacheOrFetch, invalidateCache } from '@/lib/cache';
import {
  PROGRAM_SLUG_ALIASES,
  canonicalizeProgramSlug,
} from '@/lib/content/programSlug';
export { PROGRAM_SLUG_ALIASES } from '@/lib/content/programSlug';
import {
  getProgramSyllabus,
  type ProgramSyllabus,
} from '../../shared/programSyllabi';
import {
  getProgramCurriculum,
  type ProgramCurriculum,
} from '../../shared/programCurricula';
import {
  DIGITALLEARN_PROVIDER_NAME,
  DIGITAL_LITERACY_DURATION_LABEL,
  DIGITAL_LITERACY_MODULES,
  DIGITAL_LITERACY_PROGRAM_SLUG,
  DIGITAL_LITERACY_PROGRAM_TITLE,
  digitalLiteracyCatalogCourses,
} from '../../shared/digitalLiteracyPathway';
import {
  getProgramCurriculumManifest,
  isApprovedCurriculumReadyForAssignment,
  normalizeCourseraCourseId,
} from './programCurriculumManifest';

export const FUNDING_SOURCES = [
  'WIOA',
  'Grant',
  'Partners',
  'Employer',
  'Donation',
] as const;
export type FundingSource = typeof FUNDING_SOURCES[number];

export type LanguageSupportLevel = 'full' | 'subtitles' | 'ai-subtitles' | 'none';

export interface LanguageSupport {
  es: LanguageSupportLevel;
  pt: LanguageSupportLevel;
  fr: LanguageSupportLevel;
}

/** Public-facing label for program funding badges (stakeholder copy uses WIOA/Grant). */
export function formatFundingSourceLabel(source?: string): string {
  if (!source || source === 'WIOA') return 'WIOA/Grant';
  return source;
}

export const FUNDING_COLORS: Record<FundingSource, { bg: string; text: string; border: string }> = {
  WIOA:        { bg: 'rgba(43,123,185,0.18)',  text: '#6bb3f0', border: 'rgba(43,123,185,0.35)' },
  Grant:       { bg: 'rgba(74,155,79,0.18)',   text: '#6dd372', border: 'rgba(74,155,79,0.35)' },
  Partners:    { bg: 'rgba(139,74,155,0.18)',  text: '#c47fd4', border: 'rgba(139,74,155,0.35)' },
  Employer:    { bg: 'rgba(255,187,0,0.18)',   text: '#ffd966', border: 'rgba(255,187,0,0.35)' },
  Donation:    { bg: 'rgba(156,163,175,0.18)', text: '#c4c8cf', border: 'rgba(156,163,175,0.35)' },
};

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export interface ProgramCourse {
  slug: string;
  name: string;
  estimatedHours: number;
  description?: string;
  /** Explicit delivery boundary for versioned curricula. Undefined legacy rows are provider-backed by default. */
  kind?: 'coursera' | 'workforceap';
  courseraCourseId?: string;
  /** Official Coursera /learn slug supplied by the approved syllabus. */
  courseraSlug?: string;
  /** In-platform module content (Digital Literacy): attributed provider destinations. */
  lessons?: ReadonlyArray<{
    title: string;
    minutes: number;
    url: string;
    destinationKind?: 'verified-course' | 'language-course-catalog' | 'course-materials-fallback' | 'course-details-with-materials-fallback';
    verificationLabel?: string;
    fallbackUrl?: string;
    fallbackLabel?: string;
    /** A catalog entry must say it opens a catalog rather than a specific lesson. */
    ctaLabel?: string;
    /** Provider language-entry endpoints redirect to their root when no referrer is sent. */
    referrerPolicy?: 'no-referrer';
  }>;
  /** What the member practises in this module. */
  topics?: readonly string[];
  /** External provider provenance shown alongside linked materials. */
  provider?: {
    name: string;
    url: string;
    verifiedOn?: string;
    accessNote?: string;
    languageNote?: string;
    attribution?: string;
    license?: { name: string; url: string; termsUrl?: string };
  };
}

export interface Program {
  slug: string;
  title: string;
  category: string;
  categoryLabel: string;
  categoryColor: string;
  borderColor: string;
  icon: string;
  duration: string;
  skills: string[];
  courses: ProgramCourse[];
  partner: string;
  /**
   * Funding source that makes this program available at no cost to members.
   */
  fundingSource?: string;
  /**
   * Coursera For Business program id (returned by `listPrograms()`). When
   * set, `getOrgScopedProgramUrl` resolves the org-scoped learner URL via
   * `idx.byId.get(courseraB4BProgramId)` directly, ahead of name matching.
   *
   * Populate from `/admin/coursera` → "List B4B programs" → copy the
   * row's `id` for the matching program. Leave undefined to fall back to
   * automatic name matching against `program.title`.
   */
  courseraB4BProgramId?: string;
  languagesSupported?: LanguageSupport;
  /** Exact TWC syllabus transcription when one has been supplied. */
  syllabus?: ProgramSyllabus;
  /**
   * WorkforceAP-authored class content for programs outside the TWC
   * submission (CPT, CLT). Never set at the same time as `syllabus`.
   */
  curriculum?: ProgramCurriculum;
  /** Exact syllabus description for regulated programs. */
  description?: string;
  /**
   * True when the approved public syllabus has changed but existing member
   * progress still belongs to the previously assigned Coursera curriculum.
   * Keep new assignments dormant until the exact versioned external track is
   * validated; existing enrollments retain their immutable legacy version.
   */
  curriculumMigrationPending?: boolean;
  /**
   * Direct link to a one-stop external course (no Coursera provisioning).
   * When set, every "enroll" / "launch" CTA for this program opens this URL
   * instead of the apply form or the Coursera launch route.
   */
  externalCourseUrl?: string;
}

function normalizeDiscoveredProgramTitle(title: string): string {
  return title.replace('Heath Information', 'Health Information').trim();
}

export function getDiscoveredProgram(program: Program | string) {
  const slug = typeof program === 'string' ? program : program.slug;
  return DISCOVERED_COURSERA_PROGRAMS[slug];
}

function inferDiscoveredPartnerLabel(program: Program | string): string | null {
  const discovered = getDiscoveredProgram(program);
  if (!discovered) return null;

  const title = normalizeDiscoveredProgramTitle(discovered.courseraCollectionTitle ?? discovered.title ?? '');
  const brandedSuffix = title.match(/\(([^)]+)\)\s*$/)?.[1]?.trim();
  const recognizedCredentialBrands = new Set(['Google', 'IBM', 'Amazon Web Services', 'Microsoft', 'CompTIA']);
  if (brandedSuffix && recognizedCredentialBrands.has(brandedSuffix)) return brandedSuffix;
  if (title.startsWith('CompTIA ')) return 'CompTIA';

  const partners = Array.from(
    new Set(
      discovered.courses
        .map((course: CourseraDiscoveredCourse) => course.partner)
        .filter((p): p is string => Boolean(p))
    )
  );
  if (partners.length === 1) return partners[0] ?? null;

  return 'Coursera partners';
}

export function getProgramDisplayTitle(program: Program | string): string {
  const syllabus = getProgramSyllabus(typeof program === 'string' ? program : program.slug);
  if (syllabus) return syllabus.title;
  const discovered = getDiscoveredProgram(program);
  if (!discovered) return typeof program === 'string' ? program : program.title;
  return normalizeDiscoveredProgramTitle(discovered.courseraCollectionTitle ?? discovered.title ?? '');
}

export function getProgramDisplayPartner(program: Program | string): string {
  if (typeof program === 'string') {
    return inferDiscoveredPartnerLabel(program) ?? program;
  }
  return inferDiscoveredPartnerLabel(program) ?? program.partner;
}

export const PROGRAM_CATEGORY_COLORS: Record<string, string> = {
  'digital-literacy': '#666',
  'it-cyber': '#ad2c4d',
  'ai-software': '#8b4a9b',
  business: '#a47f38',
  'cloud-data': '#2b7bb9',
  healthcare: '#4a9b4f',
  manufacturing: '#1a1a1a',
};

type OperationalCourseSnapshot = {
  name: string;
  hours: number;
  description: string;
  courseraSlug?: string;
  courseraCourseId?: string;
};

/**
 * Frozen operational snapshots for repurposed program slugs.
 *
 * The August 2026 EDvera amendments replaced these public curricula. Existing
 * CourseProgress rows and Enterprise Coursera assignments still use the course
 * keys below, so changing them in place would make progress disappear and can
 * launch an unrelated legacy course by array index. Public marketing reads the
 * approved syllabus directly; the portal stays on this snapshot until the
 * curriculum-version migration and B4B assignment are completed together.
 *
 * Project Management (December 26, 2026 owner revision): the public syllabus
 * moved to 11 courses (both PM4R courses retired; Agile and Hybrid Approaches,
 * High Performing PMOs and Managing Projects with AI added; four courses
 * reordered). The portal keeps the 10-course list below, which is the list
 * every current learner was assigned and the list in the committed Coursera
 * Curriculum download for collection `1cvGr`, because:
 * - the three new courses have no Coursera course id in this repo yet, so
 *   they could not be launched or credited and would fall back to positional
 *   `-course-N` keys;
 * - completion is strict `coursesCompleted === totalCourses`, so swapping the
 *   list in place would turn a finished 10/10 learner into 8/11 and drop them
 *   from completer counts in funder reports.
 * Remove this entry only together with the three real course ids, a fresh
 * Curriculum download, and the program owner's decision for learners who
 * already completed a retired PM4R course.
 */
const LEGACY_OPERATIONAL_COURSES: Readonly<Record<string, readonly OperationalCourseSnapshot[]>> = {
  'project-management-professional-certificate-microsoft': [
    { name: 'Project Management Fundamentals', hours: 16, description: 'Introduction to key concepts such as scope, schedule, and risk in managing successful projects.' },
    { name: 'Team Building and Leadership in Project Management', hours: 14, description: 'Covers leadership styles, motivation, and strategies for building and managing strong project teams.' },
    { name: 'Project Manager Engagement with Stakeholders', hours: 12, description: 'Identify stakeholders and build effective communication and engagement strategies.' },
    { name: 'Process Groups and Processes in Project Management', hours: 15, description: "Details PMI's five process groups and their roles in organizing and executing project activities." },
    { name: 'PMP Formulas', hours: 16, description: 'Focus on quantitative PMP exam formulas including cost and schedule performance metrics.' },
    { name: 'Project Management Principles', hours: 14, description: 'Reviews ethical and foundational principles that guide decision-making and project leadership.' },
    { name: 'PM4R Agile: Agile Mindset in Development Projects', hours: 21, description: 'Introduces Agile values and tools in international development and nonprofit project environments.' },
    { name: 'PM4R Agile: 5 Steps for Hybrid Management of Projects', hours: 19, description: 'Teaches a hybrid methodology for blending traditional and Agile practices across sectors.' },
    { name: 'Project Management Performance Domains', hours: 14, description: 'Explores PMI-defined domains such as planning, delivery, and stakeholder engagement.' },
    { name: 'PMP Application Process and Practice Exam', hours: 19, description: 'Provides step-by-step application support and includes a full-length practice PMP® exam.' },
  ],
  'data-analytics-professional-certificate-google': [
    { name: 'Introduction to Management Consulting', hours: 5, description: 'What management consultants do and how to implement these skills in an organizational setting.' },
    { name: 'Introduction to Business Analysis', hours: 13, description: 'Learn the fundamentals of business analysis and its significance within organizations.' },
    { name: 'Introduction to Data Analytics', hours: 11, description: 'Understand the fundamentals of the management and data process, including gathering, cleaning, analyzing, and sharing data.' },
    { name: 'Foundations: Data, Data, Everywhere', hours: 12, description: 'Introduction to the world of data analytics through hands-on curriculum developed by Google.' },
    { name: 'Ask Questions to Make Data-Driven Decisions', hours: 15, description: "Build on your understanding of data analytics — ask effective questions, make data-driven decisions, and meet stakeholders' needs." },
    { name: 'Prepare Data for Exploration', hours: 18, description: 'Use tools like spreadsheets and SQL to extract and use the right data, and learn how to organize and protect data.' },
    { name: 'Retrieve and prep data', hours: 1, description: 'Retrieve and prepare data for analysis using structured tools and workflows.' },
    { name: 'Process Data from Dirty to Clean', hours: 16, description: 'Check and clean your data using spreadsheets and SQL, and verify and report your data cleaning results.' },
    { name: 'Analyze Data to Answer Questions', hours: 25, description: "Apply everything you've learned to make sense of the data you've collected." },
    { name: 'Share Data through the Art of Visualization', hours: 18, description: 'Visualize and present your data findings — including how visual dashboards bring data to life.' },
    { name: 'Google Data Analytics Capstone: Complete a Case Study', hours: 10, description: 'Complete a case study to prepare for your data analytics job hunt — commonly used by employers to assess analytical skills.' },
    { name: 'Business Analysis: Preparation Exam for ECBA Certification', hours: 3, description: 'Prepare for the Entry Certificate in Business Analysis (ECBA) exam offered by the IIBA.' },
    { name: 'Management and Data Analytics Lab and workforce readiness', hours: 13, description: 'Applied lab, project work, and workforce-readiness preparation to consolidate management and data analytics skills.' },
  ],
  'data-science-professional-certificate-ibm': [
    { name: 'What is Data Science?', hours: 12, description: "Introduces the field of data science, explaining its significance in today's data-driven world." },
    { name: 'Introduction to Data Engineering', hours: 14, description: 'Foundations of data engineering — the data-engineering lifecycle, data platforms and pipelines, and choosing the right data store for the job.' },
    { name: 'Python for Data Science, AI & Development', hours: 24, description: 'Develop core Python skills used by data scientists, AI engineers, and developers.' },
    { name: 'Databases and SQL for Data Science with Python', hours: 18, description: 'Comprehensive intro to SQL (Structured Query Language) and its application in data science.' },
    { name: 'Data Analysis with Python', hours: 16, description: 'Essential skills for analyzing data using Python, aimed at aspiring Data Scientists and Analysts.' },
    { name: 'Data Visualization with Python', hours: 19, description: 'Focuses on the essential skill of visualizing data to tell compelling stories.' },
    { name: 'Machine Learning with Python', hours: 20, description: 'Equips learners with essential skills in machine learning using Python.' },
    { name: 'Relational Database Administration (DBA)', hours: 21, description: 'Administer relational databases — access control and security, backup and recovery, monitoring, automation, and performance tuning across MySQL, PostgreSQL, and IBM Db2.' },
    { name: 'Relational Database Administration Capstone Project', hours: 16, description: 'Apply database administration skills end to end in a portfolio-ready capstone — design, ETL, security, optimization, and day-to-day database operations.' },
  ],
};

/**
 * Live Coursera Learning Path operational course lists where Enterprise
 * delivery contains more courses than the verbatim TWC filing PDF.
 *
 * For Net+Sec+ (`cybersecurity-professional-certificate-google`):
 * - TWC filing (`shared/programSyllabi.ts` + `marketing/src/data/programs.ts`)
 *   stays strictly locked to the 14-row, 160-hour signed PDF
 *   (`sourceSha256: 22f28a7d1e174054d5d7226b559b7ccaeddd885d8f77cfcf78f7a05289af6da2`)
 *   so `/programs/price-list` and `lib/billing/twoStage/**` never drift from
 *   the regulatory filing.
 * - Live Coursera delivery (collection `81uci`, Learning Path
 *   `gCtwKvPFS36rcCrzxSt-Yg`) contains all 18 courses below: the 13 shared
 *   courses, 3 Google Cybersecurity courses omitted from the PDF (Automate
 *   Cybersecurity Tasks with Python, Tools of the Trade: Linux and SQL, Sound
 *   the Alarm: Detection and Response), and the 2 separate Infosec exam-prep
 *   courses (CompTIA Network+, CompTIA Security+ 701) that the PDF collapsed
 *   into row 14.
 * - Keeping the app operational list locked to all 18 courses prevents
 *   inflated early percentages (10/14 = 71% vs 10/18 = 56%; 13/14 = 93% vs
 *   13/18 = 72%), eliminates the unreachable 93% ceiling, and ensures all 18
 *   courses launch, reconcile, unlock Skill Missions, and celebrate completion
 *   accurately at 18/18 = 100%. Planned hours remain scaled to 160 total
 *   (proportional to Coursera duration hours) to match the program syllabus.
 *   Do NOT "fix" this back to 14 rows without updating Coursera collection
 *   `81uci` and obtaining a matching TWC amendment.
 *
 * For CompTIA A+ (`comptia-a-professional-certificate`) and Digital Marketing
 * & E-Commerce (`digital-marketing-e-commerce-google`):
 * - TWC filings (`shared/programSyllabi.ts` + `marketing/src/data/programs.ts`)
 *   remain strictly locked to their signed PDFs (160h each).
 * - Live Coursera collections `JpPZG` (10 courses, incl. `pG5HkGel…`) and
 *   `pzskj` (11 courses; Coursera dropped *Make the Sale* and added 5 live
 *   courses) both carry a WorkforceAP `Lab, Project, and Test Preparation` row
 *   at the end to preserve Mike's 2026-09-20 denominator rule and the existing
 *   syllabus-index `COURSE_SLUG_REMAP` anchors (A+ #5/#9, DM #5).
 * - Planned hours remain scaled to each TWC PDF's exact clockHours + labHours
 *   (A+: 83 + 77 = 160h; DM: 102 + 58 = 160h) via largest-remainder scaling of
 *   Coursera `durationHours`.
 */
const LIVE_OPERATIONAL_COURSES: Readonly<Record<string, readonly OperationalCourseSnapshot[]>> = {
  'comptia-a-professional-certificate': [
    { name: 'Technical Support Fundamentals', hours: 14, description: 'Introduction to Information Technology — computer hardware, the Internet, computer software, troubleshooting, and customer service.' },
    { name: 'IT Fundamentals and Hardware Essentials', hours: 9, description: 'Identify and install key PC hardware components. Understand the role of BIOS, RAM, and CPU and their impact on system performance.' },
    { name: 'Foundations of IT and Core Hardware Components', hours: 12, description: 'In-depth understanding of key IT concepts and the critical hardware components that power modern computers — preparing for the CompTIA A+ certification.' },
    { name: 'Foundations of Computer Hardware and Storage', hours: 5, description: 'A solid foundation in computer hardware and mass storage technologies, focused on concepts critical to passing the CompTIA A+ exams.' },
    { name: 'Operating Systems and Network Fundamentals', hours: 11, description: 'Comprehensive understanding of operating systems and networking essentials, including installations across Windows 10/11, macOS, and Linux.', courseraSlug: 'packt-operating-systems-and-networking-fundamentals-bokjh', courseraCourseId: 'RP5nqGeBEe-ZVAr_5CUYPw' },
    { name: 'Networking, Peripherals, and Wireless Technologies', hours: 8, description: 'Identify and configure essential peripheral devices for optimal system performance, troubleshoot displays, and install graphics cards.' },
    { name: 'Advanced Networking, Security, and IT Operations', hours: 6, description: 'Configure wireless access points (WAPs), secure connections with encryption, and troubleshoot wireless issues in home and enterprise environments.' },
    { name: 'CompTIA Practice', hours: 5, description: 'Geared towards anyone preparing for the CompTIA A+ exam — focused on computer support and helpdesk learning techniques.' },
    { name: 'Practice Exams for CompTIA A+ Certification', hours: 6, description: 'Comprehensively prepare for the exam with expert-designed cheat sheets and two simulated mock exams.', courseraSlug: 'practice-exam-for-comptia-a', courseraCourseId: 'bbLUnmLQEe66xBLRCmM3Cw' },
    { name: 'Advanced Networking, Virtualization, and IT Security', hours: 7, description: 'Live Coursera collection JpPZG course covering advanced networking, virtualization concepts, and IT security practices supporting CompTIA A+ readiness.' },
    { name: 'Lab, Project, and Test Preparation', hours: 77, description: 'Hands-on labs, project work, and test preparation supporting all program competencies.' },
  ],
  'digital-marketing-e-commerce-google': [
    { name: 'Foundations of Digital Marketing and E-Commerce', hours: 13, description: 'Explore entry-level jobs in digital marketing and e-commerce and identify the roles and functions those jobs play within an organization.' },
    { name: 'Attract and Engage Customers with Digital Marketing', hours: 13, description: 'Attract and engage customers online using SEO, SEM, and display ads. Explore the marketing funnel and how to guide customers through each stage.' },
    { name: 'From Likes to Leads: Interact with Customers Online', hours: 13, description: 'Create effective social media marketing strategies. Build a strong online presence as part of any digital marketing plan.' },
    { name: 'Think Outside the Inbox: Email Marketing', hours: 10, description: 'Run a successful email marketing campaign — connect with customers, boost engagement, drive sales, and build loyalty.' },
    { name: 'Assess for Success: Market Analytics and Measurement', hours: 12, description: 'Use marketing analytics tools and practices. Analyze data from websites, marketing channels, and online stores to understand customer behavior.', courseraSlug: 'assess-for-success', courseraCourseId: 'FOu5AXsIEeynSxJpnIcphQ' },
    { name: 'Social Media and Digital Marketing Fundamentals', hours: 7, description: 'Live Coursera collection pzskj course covering core social media platforms, audience engagement, and integrated digital marketing fundamentals.' },
    { name: 'Social Media Content and Strategy', hours: 6, description: 'Live Coursera collection pzskj course covering social media content planning, creative formats, publishing workflows, and campaign strategy.' },
    { name: 'Strategic Digital Marketing: Digital Marketing Channels', hours: 4, description: 'Live Coursera collection pzskj course evaluating paid, owned, and earned digital marketing channels and how they work together across the funnel.' },
    { name: 'Satisfaction Guaranteed: Develop Customer Loyalty Online', hours: 7, description: 'Strategies for building customer loyalty in e-commerce, w/ tools to develop client relationships.' },
    { name: 'SEO and Content Optimization for Digital Marketing', hours: 11, description: 'Live Coursera collection pzskj course covering search engine optimization, keyword strategy, on-page structure, and content performance.' },
    { name: 'Digital Marketing with AI', hours: 6, description: 'Live Coursera collection pzskj course applying generative AI workflows to content ideation, campaign personalization, and marketing operations.' },
    { name: 'Lab, Project, and Test Preparation', hours: 58, description: 'Hands-on labs, project work, and test preparation supporting all program competencies.' },
  ],
  'cybersecurity-professional-certificate-google': [
    { name: 'Introduction to Networking', hours: 2, description: 'Phase 1 (Net+): Ethernet technology basics and how data is forwarded across an Ethernet network. Establishes shared vocabulary for everything that follows.' },
    { name: 'Networking Fundamentals', hours: 12, description: 'Phase 1 (Net+): Master network theory, internet infrastructure, basic network security, management, and structured troubleshooting — the core competencies measured on the CompTIA Network+ exam.' },
    { name: 'Network Foundations and Addressing', hours: 11, description: 'Phase 1 (Net+): Design efficient network architectures for both small and enterprise environments. IP addressing, subnetting, and architecture trade-offs.' },
    { name: 'CCNA Foundations – Networking Basics and Cisco IOS Essentials', hours: 8, description: 'Phase 1 (Net+): Foundational understanding of the OSI and TCP/IP networking models and how Cisco IOS implements them.' },
    { name: 'TCP/IP and Advanced Topics', hours: 4, description: 'Phase 1 (Net+): In-depth study of the TCP/IP protocol suite — ports, services, encapsulation, and protocol-level troubleshooting.' },
    { name: 'Basics of Cisco Networking', hours: 5, description: 'Phase 1 (Net+): Hands-on Cisco device configuration — switching, routing fundamentals, and command-line operations on enterprise networking equipment.' },
    { name: 'Networking, Peripherals, and Wireless Technologies', hours: 10, description: 'Phase 1 (Net+): Wireless networking standards, peripheral configuration, and the integration points between end-user devices and the network.' },
    { name: 'Networking in Google Cloud: Network Security', hours: 2, description: 'Bridge Phase: Modern cloud networking — VPCs, firewall rules, Cloud Armor, Identity-Aware Proxy, and hybrid/multi-cloud connectivity.' },
    { name: 'Foundations of Cybersecurity', hours: 8, description: 'Phase 2 (Sec+): Recognize core cybersecurity analyst competencies, identify how attacks impact business operations, explain security ethics, and identify common analyst tools — including an introduction to SIEM platforms.' },
    { name: 'Connect and Protect: Networks and Network Security', hours: 9, description: 'Phase 2 (Sec+): Apply networking knowledge to defense — secure networks against intrusion tactics, apply system hardening, and configure VPNs, firewalls, and segmentation.' },
    { name: 'Play It Safe: Manage Security Risks', hours: 8, description: 'Phase 2 (Sec+): Examine how organizations use security frameworks (NIST CSF, ISO 27001) and controls to protect operations. Use SIEM tools and incident-response playbooks.' },
    { name: 'Automate Cybersecurity Tasks with Python', hours: 13, description: 'Phase 2 (Sec+): Use Python scripting, regular expressions, file I/O, and automation logic to parse logs, streamline analyst workflows, and scale security operations.' },
    { name: 'Tools of the Trade: Linux and SQL', hours: 12, description: 'Phase 2 (Sec+): Build hands-on command-line fluency in Linux and query security access logs using SQL filters, joins, and aggregations.' },
    { name: 'Assets, Threats, and Vulnerabilities', hours: 11, description: 'Phase 2 (Sec+): Classify assets, analyze attack surfaces, identify threats (social engineering, malware, web exploits), and summarize threat modeling — including the MITRE ATT&CK framework and cryptography fundamentals.' },
    { name: 'Sound the Alarm: Detection and Response', hours: 9, description: 'Phase 2 (Sec+): Monitor alerts with SIEM and packet analyzers, triage incidents, follow incident-response playbooks, and document containment and recovery steps.' },
    { name: 'Put It to Work: Prepare for Cybersecurity Jobs', hours: 5, description: 'Phase 3: Determine when and how to escalate incidents, engage with the cybersecurity community, and prepare for interviews.' },
    { name: 'CompTIA Network+', hours: 11, description: 'Phase 3 (Exam Prep): Targeted CompTIA Network+ (N10-009) exam preparation covering networking concepts, infrastructure, operations, security, and troubleshooting.' },
    { name: 'CompTIA Security+ 701', hours: 20, description: 'Phase 3 (Exam Prep): Targeted CompTIA Security+ (SY0-701) exam preparation covering general security concepts, threats and vulnerabilities, security architecture, operations, and governance.' },
  ],
};

function mkProgram(
  title: string,
  category: string,
  categoryLabel: string,
  categoryColor: string,
  icon: string,
  duration: string,
  skills: string[],
  courseNames: string[],
  partner: string,
  defaultHours = 10,
  /** Preserve slug when display title changes (URLs, enrollments). */
  slugOverride?: string,
  fundingSource: string = 'WIOA',
  languagesSupported?: LanguageSupport
): Program {
  const slug = slugOverride ?? slugify(title);
  const canonicalCategoryColor = PROGRAM_CATEGORY_COLORS[category] ?? categoryColor;
  const discoveredCourses = DISCOVERED_COURSERA_PROGRAMS[slug]?.courses;
  const catalogCourses: ProgramCourse[] = discoveredCourses?.length
    ? discoveredCourses.map((course: CourseraDiscoveredCourse) => ({
        slug: course.slug,
        name: course.name,
        estimatedHours: course.estimatedHours ?? defaultHours,
        courseraCourseId: course.courseId,
      }))
    : courseNames.map((name, i) => ({
        slug: `${slug}-course-${i + 1}`,
        name,
        estimatedHours: defaultHours,
      }));

  const syllabus = getProgramSyllabus(slug);
  // A program is either a TWC transcription or an in-house curriculum, never
  // both: the syllabus is the regulated source and always wins. The frozen
  // operational snapshot outranks both — see LEGACY_OPERATIONAL_COURSES.
  const curriculum = syllabus ? undefined : getProgramCurriculum(slug);
  const legacyOperationalCourses = LEGACY_OPERATIONAL_COURSES[slug];
  const liveOperationalCourses = LIVE_OPERATIONAL_COURSES[slug];
  const operationalCourses = legacyOperationalCourses ?? liveOperationalCourses ?? syllabus?.courses;
  const normalizeCourseName = (name: string) =>
    name
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/\bw\//g, 'with ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const courses: ProgramCourse[] = operationalCourses
    ? operationalCourses.map((course, index) => {
        const officialCourseraSlug =
          'courseraSlug' in course && typeof course.courseraSlug === 'string'
            ? course.courseraSlug
            : undefined;
        // An explicit id on the syllabus entry is authoritative: the regulated
        // title may legitimately differ from Coursera's ("Introduction to
        // Artificial Intelligence" vs "... (AI)"), and the name matcher must
        // stay exact so it never credits a neighbouring course by accident.
        const officialCourseraId =
          'courseraCourseId' in course && typeof course.courseraCourseId === 'string'
            ? normalizeCourseraCourseId(course.courseraCourseId)
            : undefined;
        const discovered =
          (officialCourseraId
            ? catalogCourses.find(
                (candidate) =>
                  normalizeCourseraCourseId(candidate.courseraCourseId) === officialCourseraId,
              )
            : undefined)
          ?? catalogCourses.find(
            (candidate) => normalizeCourseName(candidate.name) === normalizeCourseName(course.name),
          );
        return {
          slug:
            discovered?.slug
            ?? officialCourseraSlug
            ?? `${slug}-course-${index + 1}`,
          name: course.name,
          estimatedHours: course.hours,
          description: course.description,
          courseraCourseId: discovered?.courseraCourseId ?? officialCourseraId,
          courseraSlug: discovered?.slug ?? officialCourseraSlug,
        };
      })
    : curriculum
      ? curriculum.courses.map((course, index) => {
          return {
            // In-house curricula use stable local keys even if a provider
            // discovery row later happens to share the same display name.
            slug: `${slug}-course-${index + 1}`,
            name: course.name,
            estimatedHours: course.hours,
            description: course.description,
            kind: course.kind,
          };
        })
      : catalogCourses;
  return {
    slug,
    title: syllabus?.title ?? title,
    category,
    categoryLabel,
    categoryColor: canonicalCategoryColor,
    borderColor: canonicalCategoryColor,
    icon,
    duration: syllabus
      ? `${syllabus.totalHours} hours • ${syllabus.deliveryFormat}`
      : curriculum
        ? curriculum.status === 'owner-verified'
          ? `${curriculum.totalHours} hours • ${curriculum.deliveryFormat}`
          : 'Hours and delivery format pending owner verification'
        : duration,
    skills,
    courses,
    partner,
    fundingSource,
    courseraB4BProgramId: 'TpIlAogTQ8-SJQKIE8PP9w',
    languagesSupported,
    syllabus,
    curriculum,
    description: syllabus?.description,
    // Every regulated program with a frozen approved manifest stays dormant
    // until its exact external Coursera track is validated. This must not
    // depend on whether its legacy course keys happened to change: UX keeps
    // stable keys but still cannot accept new assignments while its approved
    // provider set is incomplete.
    curriculumMigrationPending:
      Boolean(getProgramCurriculumManifest(slug))
      && !isApprovedCurriculumReadyForAssignment(slug),
  };
}

/**
 * Ops (9/3/26): Digital Literacy is the free DigitalLearn.org pathway, opened
 * module by module inside the member portal. See shared/digitalLiteracyPathway.ts.
 */
const DIGITAL_LITERACY_PROGRAM_DURATION = DIGITAL_LITERACY_DURATION_LABEL;

export const PROGRAMS: Program[] = [
  {
    ...mkProgram(DIGITAL_LITERACY_PROGRAM_TITLE, 'digital-literacy', 'Digital Literacy', '#666', '💻', DIGITAL_LITERACY_PROGRAM_DURATION, ['Digital literacy', 'Email', 'Online safety', 'Video meetings', 'Cloud storage', 'Microsoft Word', 'Online job applications'], DIGITAL_LITERACY_MODULES.map((module) => module.name), DIGITALLEARN_PROVIDER_NAME, 1, DIGITAL_LITERACY_PROGRAM_SLUG, 'Grant', { es: 'full', pt: 'none', fr: 'none' }),
    // The ten DigitalLearn modules are WorkforceAP in-platform modules
    // (kind: 'workforceap'), so the member launch route opens the portal
    // module page with the linked lessons instead of Coursera.
    courses: digitalLiteracyCatalogCourses(DIGITAL_LITERACY_PROGRAM_SLUG),
  },
  mkProgram('IT Support Professional Certificate (IBM)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '💻', '3-5 months, 10 hrs/week', ['Help desk', 'Hardware', 'Software', 'Customer service'], ['Introduction to Technical Support', 'Introduction to Hardware and Operating Systems', 'Introduction to Software, Programming, and Databases', 'Introduction to Networking and Storage', 'Introduction to Cybersecurity Essentials', 'Introduction to Cloud Computing', 'Technical Support Case Studies and Capstone Project'], 'IBM', 10, undefined, 'WIOA', { es: 'ai-subtitles', pt: 'full', fr: 'ai-subtitles' }),
  // Collection tEMYo has 12 discovered Coursera courses (learningPathId still pending capture from admin UI);
  // defaultHours=10 sums to 120h placeholder until a TWC syllabus PDF is supplied.
  mkProgram('IT Support and Entry-level Cybersecurity Certificate (IBM)', 'it-cyber-entry', 'IT & Cybersecurity', '#ad2c4d', '🛡️', '3-5 months, 10 hrs/week', ['Help desk', 'Networking', 'Security fundamentals', 'Incident response'], [], 'IBM', 10, 'it-support-and-entry-level-cyber-security-certificate', 'WIOA', { es: 'ai-subtitles', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('AI Practitioner Professional Certificate (AWS)', 'ai-software', 'AI & Software Dev', '#8b4a9b', '🤖', '3-5 months, 10 hrs/week', ['AI/ML', 'Generative AI', 'AI ethics', 'NLP'], ['Introduction to Artificial Intelligence (AI)', 'Artificial Intelligence: An Overview', 'Introduction to Digital Transformation Part 1', 'AI For All', 'AI Concepts and Strategy', 'Generative AI for Everyone', 'Machine Learning for All', 'AI Ethics and Governance', 'Natural Language Processing', 'Computer Vision Fundamentals', 'AI for Healthcare', 'AI Product Management', 'Reinforcement Learning', 'AI Capstone Project', 'AI Practitioner Cert Prep', 'Emerging AI Technologies'], 'Amazon Web Services', 10, 'ai-practitioner-professional-certificate-aws', 'WIOA', { es: 'ai-subtitles', pt: 'full', fr: 'none' }),
  mkProgram('AI and Software Developer Professional Certificate (IBM)', 'ai-software', 'AI & Software Dev', '#8b4a9b', '🤖', '3-5 months, 10 hrs/week', ['Software engineering', 'Python', 'React', 'Cloud'], ['Introduction to Software Engineering', 'Introduction to HTML, CSS, & JavaScript', 'Getting Started with Git and GitHub', 'Python for Data Science, AI & Development', 'Developing Front-End Apps with React', 'Developing Back-End Apps with Node.js and Express', 'Django Application Development with SQL and Databases', 'Introduction to Containers w/ Docker, Kubernetes & OpenShift', 'Application Development using Microservices and Serverless', 'Software Developer Career Guide and Interview Preparation'], 'IBM', 10, 'software-developer-professional-certificate-ibm', 'WIOA', { es: 'ai-subtitles', pt: 'full', fr: 'none' }),
  mkProgram('Project Management Professional Certificate (Microsoft)', 'business', 'Business', '#a47f38', '💼', '3-5 months, 10 hrs/week', ['Agile', 'Scrum', 'MS Project', 'Risk management'], ['Project Management Foundations', 'Initiating and Planning Projects', 'Project Scheduling and Cost Management', 'Managing Project Risks, Changes and Stakeholders', 'Project Leadership, Communication and Stakeholder Management', 'Agile Project Management', 'Microsoft Project & Power BI for Project Managers', 'Project Management Capstone'], 'Microsoft', 10, undefined, 'WIOA', { es: 'full', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('Management Analyst & Business Intelligence Professional Certificate', 'cloud-data', 'Cloud & Data', '#a47f38', '📊', '3-5 months, 10 hrs/week', ['Management consulting', 'Business analysis', 'Strategy', 'Financial analysis', 'Data-driven decisions'], ['Foundations: Data, Data, Everywhere', 'Ask Questions to Make Data-Driven Decisions', 'Prepare Data for Exploration', 'Process Data from Dirty to Clean', 'Analyze Data to Answer Questions', 'Share Data Through the Art of Visualization', 'Data Analysis with R Programming', 'Google Data Analytics Capstone'], 'Google & IBM', 10, 'data-analytics-professional-certificate-google', 'WIOA', { es: 'full', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('Database Administrator (DBA) Professional Certificate (IBM)', 'cloud-data', 'Cloud & Data', '#a47f38', '📊', '3-5 months, 10 hrs/week', ['SQL', 'Database administration', 'Data engineering', 'Backup & recovery'], ['What is Data Science?', 'Tools for Data Science', 'Data Science Methodology', 'Python for Data Science, AI & Development', 'Python Project for Data Science', 'Databases and SQL for Data Science with Python', 'Data Analysis with Python', 'Data Visualization with Python', 'Machine Learning with Python', 'Applied Data Science Capstone'], 'IBM', 10, 'data-science-professional-certificate-ibm', 'WIOA', { es: 'ai-subtitles', pt: 'full', fr: 'ai-subtitles' }),
  mkProgram('AWS Cloud Technology Certificate', 'cloud-data', 'Cloud & Data', '#2b7bb9', '☁️', '3-5 months, 10 hrs/week', ['AWS', 'Cloud architecture', 'DevOps', 'Python'], ['Introduction to Information Technology and AWS Cloud', 'Providing Technical Support for AWS Workloads', 'Developing Applications in Python on AWS', 'Skills for Working as an AWS Cloud Consultant', 'DevOps on AWS and Project Management', 'Automation in the AWS Cloud', 'Data Analytics and Databases on AWS', 'Capstone: Following the AWS Well Architected Framework'], 'Amazon Web Services', 10, 'aws-cloud-technology-amazon', 'WIOA', { es: 'ai-subtitles', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('IT Automation with Python Certificate (Google)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '💻', '3-5 months, 10 hrs/week', ['Python', 'Git', 'Bash', 'APIs', 'IT automation'], ['Crash Course on Python', 'Using Python to Interact with the Operating System', 'Introduction to Git and GitHub', 'Troubleshooting and Debugging Techniques', 'Configuration Management and the Cloud', 'Automating Real-World Tasks with Python'], 'Google', 10, 'it-automation-with-python-google', 'WIOA', { es: 'full', pt: 'full', fr: 'ai-subtitles' }),
  mkProgram('CompTIA A+ Professional Certificate (CompTIA A+)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '🛡️', '3-5 months, 10 hrs/week', ['Hardware', 'Networking', 'Security', 'OS'], [], 'CompTIA', 10, 'comptia-a-professional-certificate', 'WIOA', { es: 'subtitles', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('CompTIA Net+ Professional Certificate (CompTIA Net+)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '🛡️', '3-5 months, 10 hrs/week', ['Networking', 'TCP/IP', 'Cisco', 'Wireless'], ['Introduction to Networking', 'Networking Fundamentals', 'Introduction to Contemporary Operating Systems and Hardware', 'Introduction to Networking and Storage', 'Basics of Cisco Networking', 'CCNA Foundations', 'TCP/IP and Advanced Topics', 'Operating Systems and Networking Fundamentals', 'Network Foundations and Addressing'], 'CompTIA', 10, 'comptia-network-professional-certificate', 'WIOA', { es: 'ai-subtitles', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('CompTIA Sec+ Professional Certificate (CompTIA Sec+)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '🛡️', '3-5 months, 10 hrs/week', ['Network security', 'Risk management', 'Cryptography'], [], 'CompTIA', 10, 'comptia-security-professional-certificate', 'WIOA', { es: 'ai-subtitles', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('Networking and Cybersecurity Professional Certificate (CompTIA Net+, Sec+)', 'it-cyber', 'IT & Cybersecurity', '#ad2c4d', '🛡️', '3-5 months, 10 hrs/week', ['Networking', 'Network security', 'Incident response', 'SIEM'], [], 'Google', 10, 'cybersecurity-professional-certificate-google', 'WIOA', { es: 'full', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('Digital Marketing & E-Commerce Professional Certificate (Google)', 'business', 'Business', '#a47f38', '💼', '3-5 months, 10 hrs/week', ['SEO', 'SEM', 'Email marketing', 'Analytics'], [], 'Google', 10, 'digital-marketing-e-commerce-google', 'WIOA', { es: 'full', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram('User Experience & Interface Design Professional Certificate', 'business', 'Business', '#a47f38', '💼', '3-5 months, 10 hrs/week', ['User research', 'Wireframing', 'Figma', 'Prototyping'], ['Foundations of User Experience (UX) Design', 'Start the UX Design Process: Empathize, Define, and Ideate', 'Build Wireframes and Low-Fidelity Prototypes', 'Conduct UX Research and Test Early Concepts', 'Create High-Fidelity Designs and Prototypes in Figma', 'Build Dynamic User Interfaces (UI) for Websites', 'Design a User Experience for Social Good & Prepare for Jobs', 'Lab, Project, and Test Preparation'], 'Google', 10, 'ux-design-professional-certificate-google', 'WIOA', { es: 'full', pt: 'ai-subtitles', fr: 'ai-subtitles' }),
  mkProgram(
    'Medical Billing, Coding, and Health Information Technician Certificate (MBCHIT)',
    'healthcare',
    'Healthcare',
    '#4a9b4f',
    '❤️',
    '3-5 months, 10 hrs/week',
    ['Medical coding', 'EHR', 'HIPAA', 'ICD-10'],
    [
      'Medical Terminology, Anatomy, and Physiology Fundamentals',
      'Register Patients & Validate Data',
      'Revenue Cycle, Billing, and Coding',
      'The Billing and Collection Process',
      'Medical Billing and Coding Essentials',
      'Healthcare Communication and Compliance',
      'Health Information Management',
      'Medical Coding: ICD-10-CM',
      'Medical Coding: CPT & HCPCS',
      'Healthcare Reimbursement',
      'Electronic Health Records',
      'Medical Coding Capstone',
      'Healthcare Privacy and Security',
      'Medical Office Administration',
      'Medical Billing & Coding Practicum',
    ],
    'Healthcare Career Pathway',
    10,
    'health-information-technology-mchit',
    'WIOA',
    { es: 'none', pt: 'none', fr: 'none' }
  ),
  mkProgram('Certified Production Technician (CPT)', 'manufacturing', 'Manufacturing', '#1a1a1a', '🏭', '3-5 months, 10 hrs/week', ['Safety', 'Quality practices', 'Manufacturing processes', 'Maintenance awareness'], ['Introduction to Manufacturing', 'Blueprint Reading and Technical Drawing', 'Machining and CNC Operations', 'Welding Fundamentals', 'Quality Control and Inspection', 'Safety and OSHA Compliance', 'Lean Manufacturing Principles', 'Production Technology Capstone'], 'MSSC / NAM', 10, undefined, 'WIOA', { es: 'none', pt: 'none', fr: 'none' }),
  mkProgram('Certified Logistics Technician (CLT)', 'manufacturing', 'Manufacturing', '#1a1a1a', '🏭', '3-5 months, 10 hrs/week', ['Logistics fundamentals', 'Safety', 'Inventory', 'Material handling', 'Transportation'], ['Introduction to Supply Chain Management', 'Inventory Management and Control', 'Transportation and Distribution', 'Warehouse Operations', 'Procurement and Vendor Management', 'Supply Chain Technology and SAP', 'Global Supply Chain and Trade', 'CLT Certification Preparation'], 'MSSC / NAM', 10, undefined, 'WIOA', { es: 'none', pt: 'none', fr: 'none' }),
  (() => {
    const base = mkProgram('Core Construction', 'manufacturing', 'Construction & Trades', '#1a1a1a', '🏗️', '5 hours per section', ['OSHA-10', 'Blueprint reading', 'Construction fundamentals'], ['Introduction to Construction Industry', 'Blueprint Reading and Construction Math', 'Construction Safety and OSHA-10', 'Hand and Power Tools', 'Concrete and Masonry Fundamentals', 'Carpentry and Framing Basics', 'Electrical and Plumbing Basics', 'Construction Readiness Capstone'], 'OSHA-10 / Grant', 10, 'core-construction-training-certificate', 'WIOA', { es: 'none', pt: 'none', fr: 'none' });
    // Non-Coursera OSHA-10 / Grant track: mark all 8 courses explicitly as
    // WorkforceAP-delivered so portal launch routes open in-platform modules.
    return {
      ...base,
      courses: base.courses.map((course) => ({ ...course, kind: 'workforceap' as const })),
    };
  })(),
];

/** Canonical number of training tracks in the public catalog (keep stats + hero aligned). */
export const WORKFORCEAP_PROGRAM_CATALOG_SIZE = PROGRAMS.length;

/**
 * Maps each program slug to skill scores across the 6 modern radar axes.
 * Scores 0–100 reflect how much the program builds competency on each axis.
 * Used by Skill Mapper to recommend programs that close skill gaps.
 */
export const PROGRAM_AXIS_MAP: Record<string, Record<string, number>> = {
  // Digital Literacy
  'digital-literacy-empowerment-class': {
    Analytics: 20, Engineering: 20, Design: 15, Strategy: 15, Ethics: 35, Research: 20,
  },
  // AI & Software Dev
  'ai-practitioner-professional-certificate-aws': {
    Analytics: 75, Engineering: 85, Design: 20, Strategy: 25, Ethics: 35, Research: 60,
  },
  'software-developer-professional-certificate-ibm': {
    Analytics: 40, Engineering: 90, Design: 35, Strategy: 25, Ethics: 25, Research: 35,
  },
  // Cloud & Data
  'aws-cloud-technology-amazon': {
    Analytics: 55, Engineering: 90, Design: 15, Strategy: 45, Ethics: 30, Research: 35,
  },
  'data-analytics-professional-certificate-google': {
    Analytics: 90, Engineering: 45, Design: 40, Strategy: 35, Ethics: 25, Research: 60,
  },
  'data-science-professional-certificate-ibm': {
    Analytics: 90, Engineering: 60, Design: 25, Strategy: 30, Ethics: 25, Research: 75,
  },
  // IT & Cybersecurity
  'comptia-a-professional-certificate': {
    Analytics: 40, Engineering: 80, Design: 10, Strategy: 25, Ethics: 35, Research: 30,
  },
  'comptia-network-professional-certificate': {
    Analytics: 45, Engineering: 85, Design: 10, Strategy: 25, Ethics: 30, Research: 30,
  },
  'comptia-security-professional-certificate': {
    Analytics: 55, Engineering: 75, Design: 10, Strategy: 40, Ethics: 65, Research: 40,
  },
  'it-support-professional-certificate-ibm': {
    Analytics: 30, Engineering: 70, Design: 10, Strategy: 20, Ethics: 45, Research: 25,
  },
  'it-support-and-entry-level-cyber-security-certificate': {
    Analytics: 35, Engineering: 70, Design: 15, Strategy: 20, Ethics: 35, Research: 30,
  },
  'it-automation-with-python-google': {
    Analytics: 45, Engineering: 85, Design: 10, Strategy: 30, Ethics: 25, Research: 35,
  },
  'cybersecurity-professional-certificate-google': {
    Analytics: 55, Engineering: 75, Design: 10, Strategy: 35, Ethics: 70, Research: 45,
  },
  // Business
  'project-management-professional-certificate-microsoft': {
    Analytics: 40, Engineering: 25, Design: 15, Strategy: 90, Ethics: 40, Research: 35,
  },
  'digital-marketing-e-commerce-google': {
    Analytics: 55, Engineering: 20, Design: 60, Strategy: 65, Ethics: 30, Research: 45,
  },
  'ux-design-professional-certificate-google': {
    Analytics: 35, Engineering: 25, Design: 90, Strategy: 30, Ethics: 35, Research: 55,
  },
  // Healthcare
  'health-information-technology-mchit': {
    Analytics: 50, Engineering: 30, Design: 10, Strategy: 25, Ethics: 75, Research: 55,
  },
  // Manufacturing
  'certified-production-technician-cpt': {
    Analytics: 35, Engineering: 70, Design: 15, Strategy: 30, Ethics: 45, Research: 25,
  },
  'certified-logistics-technician-clt': {
    Analytics: 55, Engineering: 40, Design: 10, Strategy: 65, Ethics: 30, Research: 30,
  },
  'core-construction-training-certificate': {
    Analytics: 25, Engineering: 55, Design: 20, Strategy: 25, Ethics: 60, Research: 20,
  },
};

export type RadarAxis = 'Analytics' | 'Engineering' | 'Design' | 'Strategy' | 'Service' | 'Research';
export const RADAR_AXES: RadarAxis[] = ['Analytics', 'Engineering', 'Design', 'Strategy', 'Service', 'Research'];

export interface ProgramRecommendation {
  program: Program;
  /** Which gap axis this program primarily addresses */
  primaryAxis: string;
  /** How much the program boosts the gap axis (0–100) */
  axisScore: number;
  /** Human-readable reason */
  reason: string;
  /** Total relevance score across all gap axes */
  relevance: number;
}

/**
 * Given a member skill profile and an optional target profile, recommend programs
 * that best close the member's skill gaps.
 */
export function recommendProgramsForGaps(
  memberProfile: { axis: string; value: number }[],
  targetProfile?: { axis: string; value: number }[],
  maxResults = 4,
): ProgramRecommendation[] {
  // Compute gap per axis (value is 0–1 scale)
  const gaps: { axis: string; gap: number; memberVal: number; targetVal: number }[] = RADAR_AXES.map((axis) => {
    const memberVal = memberProfile.find((p) => p.axis === axis)?.value ?? 0;
    const targetVal = targetProfile
      ? (targetProfile.find((p) => p.axis === axis)?.value ?? 0)
      : 0.7; // Default target: 70% if no occupation selected
    const gap = Math.max(0, targetVal - memberVal);
    return { axis, gap, memberVal, targetVal };
  }).filter((g) => g.gap > 0.1) // Only axes with >10% gap
    .sort((a, b) => b.gap - a.gap);

  if (gaps.length === 0) return [];

  // Score each program by how well it addresses the top gaps
  const scored: ProgramRecommendation[] = [];
  for (const program of PROGRAMS) {
    const axisMap = PROGRAM_AXIS_MAP[program.slug];
    if (!axisMap) continue;

    let totalRelevance = 0;
    let bestAxis = '';
    let bestScore = 0;

    for (const gap of gaps) {
      const programScore = axisMap[gap.axis] ?? 0;
      // Weight by gap magnitude — bigger gaps matter more
      const weighted = (programScore / 100) * gap.gap;
      totalRelevance += weighted;
      if (programScore > bestScore) {
        bestScore = programScore;
        bestAxis = gap.axis;
      }
    }

    if (totalRelevance > 0 && bestScore >= 40) {
      scored.push({
        program,
        primaryAxis: bestAxis,
        axisScore: bestScore,
        reason: `Builds ${bestAxis} skills (${bestScore}%)`,
        relevance: Math.round(totalRelevance * 100),
      });
    }
  }

  scored.sort((a, b) => b.relevance - a.relevance);
  return scored.slice(0, maxResults);
}

export const PROGRAM_TITLES = PROGRAMS.map((p) => p.title) as readonly string[];

/**
 * Legacy / alternate program slugs that older enrollment / progress rows in
 * production may carry. These must resolve to canonical catalog slugs so a
 * stale `User.enrolledProgram` doesn't strand the member at /dashboard/program
 * (the picker) when their data is otherwise sound.
 *
 * If you rename a program slug in PROGRAMS, add the OLD slug here pointing at
 * the new one. The map is checked AFTER direct + slugified-title matches so
 * canonical lookups stay zero-cost.
 *
 * Legacy production enrollments can contain slugs that predate the current
 * static catalog. Keep them resolvable until the data backfill has shipped and
 * compatibility has been retained for at least one release.
 */
/** Exact historical labels already stored before the August 2026 rename. */
export const LEGACY_PROGRAM_TITLE_VALUES = [
  'Management and Data Analyst Professional Certificate (Google/IBM)',
  'Data Analytics Professional Certificate (Google)',
  'Data Science and Database Administrator (DBA) Professional Certificate (IBM)',
  'Data Science Professional Certificate (IBM)',
  'UX Design Professional Certificate (Google)',
] as const;

/**
 * Every value that can be stored on a supported production enrollment.
 * Rollups intentionally retain the stored value, so SQL cohort queries must
 * include canonical slugs, full titles, and compatibility aliases.
 */
export const SUPPORTED_PROGRAM_STORAGE_VALUES = Array.from(
  new Set([
    ...PROGRAMS.flatMap((program) => [program.slug, program.title]),
    ...Object.keys(PROGRAM_SLUG_ALIASES),
    ...LEGACY_PROGRAM_TITLE_VALUES,
  ]),
);

export const CURRICULUM_MIGRATION_PENDING_CODE = 'CURRICULUM_MIGRATION_PENDING' as const;
export const CURRICULUM_MIGRATION_PENDING_MESSAGE =
  'This program is accepting applications, but training assignment is temporarily paused while its updated Coursera curriculum is activated.';

/**
 * Public applications may keep selecting an amended program while its new
 * Enterprise Coursera curriculum is being activated. Training writers must
 * call this guard before creating or changing an enrollment so a new learner
 * is never placed into the retired curriculum retained for existing progress.
 */
export function isCurriculumMigrationPending(programValue: string | null | undefined): boolean {
  if (!programValue?.trim()) return false;
  return getProgramByInterestValue(programValue)?.curriculumMigrationPending === true;
}

/** Resolve program from stored interest (slug or full title from apply/signup lists). */
export function getProgramByInterestValue(interest: string): Program | undefined {
  const trimmed = interest.trim();
  if (!trimmed) return undefined;
  const bySlug = PROGRAMS.find((p) => p.slug === canonicalizeProgramSlug(trimmed));
  if (bySlug) return bySlug;
  const slugGuess = slugify(trimmed);
  const bySlugGuess = PROGRAMS.find((p) => p.slug === slugGuess);
  if (bySlugGuess) return bySlugGuess;
  const aliasedSlug = PROGRAM_SLUG_ALIASES[trimmed] ?? PROGRAM_SLUG_ALIASES[slugGuess];
  if (aliasedSlug) {
    const byAlias = PROGRAMS.find((p) => p.slug === aliasedSlug);
    if (byAlias) return byAlias;
  }
  return PROGRAMS.find((p) => p.title === trimmed);
}

/**
 * Resolve a catalog program from a slug or other stored label (e.g. `enrolledProgram` may be a
 * canonical slug or a full program title). Prefer this over matching `slug` alone.
 */
export function getProgramBySlug(slug: string): Program | undefined {
  return getProgramByInterestValue(slug);
}

/** Return all programs (cached 1 hour). */
export async function getAllPrograms(): Promise<Program[]> {
  return getCacheOrFetch('programs:all', () => Promise.resolve(PROGRAMS), 3600);
}

/** Invalidate all program caches. Call after catalog mutations. */
export async function invalidateProgramCache(): Promise<void> {
  await invalidateCache('programs:*');
}
