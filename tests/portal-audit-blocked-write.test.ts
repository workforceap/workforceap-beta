import { describe, expect, it } from 'vitest';
import { apiRouteTemplates, describeBlockedWrite } from '../scripts/lib/portal-audit-blocked-write.mjs';

const ORIGIN = 'https://preview.test';
const templates = apiRouteTemplates();
const describeWrite = (url: string) => describeBlockedWrite(url, ORIGIN, templates);

describe('blocked write evidence', () => {
  it('names the app route', () => {
    expect(describeWrite(`${ORIGIN}/api/auth/login`)).toBe('/api/auth/login');
    expect(describeWrite(`${ORIGIN}/api/csp-report?x=1`)).toBe('/api/csp-report');
  });

  it('never repeats an id, name, email or query from the URL', () => {
    const url = `${ORIGIN}/api/admin/members/jane.doe@example.com/notes?token=secret`;
    expect(describeWrite(url)).toBe('/api/admin/members/[id]/notes');
    expect(describeWrite(`${ORIGIN}/api/made-up/jane-doe`)).toBe('unknown_api_route');
    expect(describeWrite(`${ORIGIN}/counselor/students/jane-doe`)).toBe('page');
    expect(describeWrite('not a url')).toBe('invalid_url');
  });

  it('prefers a literal route over a dynamic sibling', () => {
    expect(describeBlockedWrite(`${ORIGIN}/api/a/b`, ORIGIN, ['/api/a/[id]', '/api/a/b'])).toBe('/api/a/b');
    expect(describeBlockedWrite(`${ORIGIN}/api/a/x/y`, ORIGIN, ['/api/a/[...rest]'])).toBe('/api/a/[...rest]');
  });

  it('gives only the host of another site', () => {
    expect(describeWrite('https://vercel.live/_next-live/feedback?user=jane')).toBe('external:vercel.live');
  });
});
