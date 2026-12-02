/**
 * #2932: the counselor at-risk emails put caller-built URLs in CTA hrefs.
 * Escaping stopped attribute breakout but let `javascript:`/`data:` links
 * through; every href must now be an http(s) URL or the counselor portal.
 */
import { describe, expect, it } from 'vitest';

import { counselorAtRiskAlertHtml, counselorAtRiskBatchHtml } from '@/emails/counselor-at-risk-alert';

const FALLBACK = 'https://www.workforceap.org/counselor';
const UNSAFE = ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'java\nscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)'];
const UNSAFE_HREF = /href="\s*(?:java\s*script|data|vbscript):/i;

const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

function alert(urls: Partial<{ messageUrl: string; profileUrl: string; dashboardUrl: string }> = {}) {
  return counselorAtRiskAlertHtml({
    memberName: '<img src=x onerror=1>',
    memberEmail: 'ada+"<script>@example.com',
    score: 81.9,
    level: 'CRITICAL',
    factors: ['<b>no login</b>'],
    recommendedAction: '<script>alert(1)</script>',
    messageUrl: 'https://www.workforceap.org/counselor/messages?member=user-1&tab=new',
    profileUrl: 'https://www.workforceap.org/counselor/students/user-1',
    dashboardUrl: 'https://www.workforceap.org/counselor/at-risk',
    ...urls,
  });
}

function batch(urls: Partial<{ profileUrl: string; dashboardUrl: string }> = {}) {
  return counselorAtRiskBatchHtml({
    counselorName: '<b>Jordan</b>',
    memberCount: 1,
    members: [
      {
        memberName: '<svg onload=1>',
        memberEmail: 'm@example.com',
        score: 77,
        level: 'CRITICAL',
        factors: ['<i>x</i>'],
        recommendedAction: 'Call today',
        profileUrl: urls.profileUrl ?? 'https://aaul.example.com/counselor/students/user-1',
      },
    ],
    dashboardUrl: urls.dashboardUrl ?? 'https://aaul.example.com/counselor/at-risk',
  });
}

describe('counselorAtRiskAlertHtml', () => {
  it('escapes member text and keeps real CTA links (with & escaped)', () => {
    const html = alert();
    expect(html).not.toContain('<img ');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x onerror=1&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(hrefs(html)).toEqual([
      'https://www.workforceap.org/counselor/messages?member=user-1&amp;tab=new',
      'https://www.workforceap.org/counselor/students/user-1',
      'https://www.workforceap.org/counselor/at-risk',
    ]);
  });

  for (const field of ['messageUrl', 'profileUrl', 'dashboardUrl'] as const) {
    it.each(UNSAFE)(`replaces an unsafe ${field} %j with the counselor portal`, (unsafe) => {
      const html = alert({ [field]: unsafe });
      expect(html).not.toMatch(UNSAFE_HREF);
      expect(hrefs(html)).toContain(FALLBACK);
      expect(hrefs(html)).toHaveLength(3);
    });
  }

  it('cannot break out of an href with quotes', () => {
    const html = alert({ messageUrl: 'https://evil.test/" onclick="alert(1)' });
    expect(html).not.toContain('onclick="');
    expect(hrefs(html)[0]).toBe('https://evil.test/%22%20onclick=%22alert(1)');
  });
});

describe('counselorAtRiskBatchHtml', () => {
  it('escapes names and keeps tenant-domain links', () => {
    const html = batch();
    expect(html).toContain('Hi &lt;b&gt;Jordan&lt;/b&gt;,');
    expect(html).toContain('&lt;svg onload=1&gt;');
    expect(html).not.toContain('<svg ');
    expect(hrefs(html)).toEqual([
      'https://aaul.example.com/counselor/students/user-1',
      'https://aaul.example.com/counselor/at-risk',
    ]);
  });

  for (const field of ['profileUrl', 'dashboardUrl'] as const) {
    it.each(UNSAFE)(`replaces an unsafe ${field} %j with the counselor portal`, (unsafe) => {
      const html = batch({ [field]: unsafe });
      expect(html).not.toMatch(UNSAFE_HREF);
      expect(hrefs(html)).toContain(FALLBACK);
    });
  }
});
