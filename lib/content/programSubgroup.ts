import type { Program } from '@/lib/content/programs';

/** Stakeholder-facing browse groups on /programs (maps static `Program.category` + slug hints). */
export type ProgramSubgroupId =
  | 'digital-literacy'
  | 'it-support'
  | 'database'
  | 'programming'
  | 'web-programming'
  | 'leadership'
  | 'medical'
  | 'manufacturing-logistics'
  | 'construction'
  | 'other';

export type ProgramSubgroup = {
  id: ProgramSubgroupId;
  label: string;
  shortLabel: string;
  description: string;
};

const SUBGROUP_ORDER: ProgramSubgroupId[] = [
  'digital-literacy',
  'it-support',
  'database',
  'programming',
  'web-programming',
  'leadership',
  'medical',
  'manufacturing-logistics',
  'construction',
  'other',
];

export function subgroupForProgram(p: Program): ProgramSubgroupId {
  const slug = p.slug.toLowerCase();
  const title = p.title.toLowerCase();

  if (p.category === 'digital-literacy') return 'digital-literacy';
  if (p.category === 'it-cyber-entry') return 'it-support';
  if (p.category === 'healthcare' || title.includes('medical') || title.includes('health information')) {
    return 'medical';
  }
  if (p.category === 'manufacturing') {
    if (title.includes('construction') || title.includes('osha')) return 'construction';
    if (title.includes('logistics') || title.includes('supply')) return 'manufacturing-logistics';
    return 'manufacturing-logistics';
  }
  if (p.category === 'business') {
    if (title.includes('project management')) return 'leadership';
    if (title.includes('ux') || title.includes('design')) return 'web-programming';
    if (title.includes('marketing') || title.includes('e-commerce') || title.includes('ecommerce')) {
      return 'leadership';
    }
    return 'leadership';
  }
  if (slug.includes('ux-design')) return 'web-programming';
  if (p.category === 'ai-software') {
    if (title.includes('software developer') || slug.includes('software-developer')) return 'programming';
    if (title.includes('ai practitioner') || title.includes('ai and')) return 'programming';
    return 'programming';
  }
  if (p.category === 'cloud-data') {
    if (slug.includes('data-analytics') || slug.includes('data-science')) return 'database';
    return 'database';
  }
  if (p.category === 'it-cyber') {
    if (title.includes('security') || title.includes('cyber')) return 'it-support';
    if (title.includes('network')) return 'it-support';
    if (title.includes('automation') || title.includes('python')) return 'programming';
    return 'it-support';
  }
  return 'other';
}

export function programsBySubgroup(programs: Program[]): Map<ProgramSubgroupId, Program[]> {
  const map = new Map<ProgramSubgroupId, Program[]>();
  for (const id of SUBGROUP_ORDER) {
    map.set(id, []);
  }
  for (const p of programs) {
    const id = subgroupForProgram(p);
    map.get(id)!.push(p);
  }
  return map;
}

export function orderedSubgroupIdsWithPrograms(programs: Program[]): ProgramSubgroupId[] {
  const map = programsBySubgroup(programs);
  return SUBGROUP_ORDER.filter((id) => (map.get(id)?.length ?? 0) > 0);
}
