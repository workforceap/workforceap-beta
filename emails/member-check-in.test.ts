/**
 * Member check-in mail puts the first name in the greeting and the dashboard
 * URL / CTA in an href. Hostile values must not become markup.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { memberCheckInHtml } from './member-check-in';

const HOSTILE_NAME = '<script>alert(1)</script>';
const HOSTILE_URL = 'https://evil.test/" onclick="alert(1)';
const HOSTILE_HREFS = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', '//evil.example/x'];

describe('memberCheckInHtml', () => {
  it('escapes the first name, lead, CTA, and dashboard href', () => {
    const html = memberCheckInHtml({
      firstName: HOSTILE_NAME,
      dashboardUrl: HOSTILE_URL,
      ctaText: '<img src=x onerror=alert(1)>',
      leadText: '<svg onload=alert(1)>',
    });
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<svg'));
    assert.ok(!html.includes('href="https://evil.test/" onclick='));
    assert.ok(html.includes('Hi &lt;script&gt;alert(1)&lt;/script&gt;,'));
    assert.ok(html.includes('href="https://evil.test/%22%20onclick=%22alert(1)"'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('&lt;svg onload=alert(1)&gt;'));
  });

  it('replaces an unsafe-scheme dashboard URL with a safe https link', () => {
    for (const bad of HOSTILE_HREFS) {
      const html = memberCheckInHtml({ firstName: 'Ana', dashboardUrl: bad });
      assert.ok(!/javascript:|vbscript:|data:text|\/\/evil\.example/i.test(html), bad);
      assert.ok(/<a href="https:\/\/[^"]+"/.test(html), bad);
    }
  });

  it('keeps a valid dashboard URL', () => {
    const html = memberCheckInHtml({ firstName: 'Ana', dashboardUrl: 'https://aaul.example/dashboard/program' });
    assert.ok(html.includes('href="https://aaul.example/dashboard/program"'));
  });
});
