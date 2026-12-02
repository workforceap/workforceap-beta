import test from 'node:test';
import assert from 'node:assert/strict';
import { counselorAssignedHtml } from './counselor-assigned';

const HOSTILE_HREFS = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', '//evil.example/x'];

test('names the counselor and links Messages', () => {
  const html = counselorAssignedHtml({ firstName: 'Ana', counselorName: 'Jordan', messagesUrl: 'https://www.workforceap.org/dashboard/messages' });
  assert.match(html, /Hi Ana/);
  assert.match(html, /<strong>Jordan<\/strong>/);
  assert.match(html, /href="https:\/\/www\.workforceap\.org\/dashboard\/messages"/);
});

test('escapes names and attribute breakout in the messages URL', () => {
  const html = counselorAssignedHtml({ firstName: '<b>x</b>', counselorName: '<script>x</script>', messagesUrl: 'https://evil.test/" onclick="alert(1)' });
  assert.doesNotMatch(html, /<b>x<\/b>|<script>/);
  assert.doesNotMatch(html, /onclick="alert/);
  assert.match(html, /href="https:\/\/evil\.test\/%22%20onclick=%22alert\(1\)"/);
});

const AAUL_BRANDING = {
  orgId: 'org-aaul',
  name: 'AAUL',
  logoUrl: 'https://cdn.example.com/aaul-logo.png',
  primaryColor: '#004B87',
  supportEmail: 'help@aaul.example',
  domain: 'https://aaul.example',
  domainLabel: 'aaul.example',
};

test('replaces unsafe-scheme messagesUrl with a safe https link', () => {
  for (const bad of HOSTILE_HREFS) {
    const html = counselorAssignedHtml({ firstName: 'A', counselorName: 'C', messagesUrl: bad });
    assert.doesNotMatch(html, /javascript:|vbscript:|data:text|\/\/evil\.example/i, bad);
    assert.match(html, /href="https:\/\/[^"]+"/, bad);
  }
});

test('falls back to the tenant domain for an unsafe messagesUrl and keeps a valid tenant link', () => {
  const fallback = counselorAssignedHtml({ firstName: 'A', counselorName: 'C', messagesUrl: 'javascript:alert(1)', branding: AAUL_BRANDING });
  assert.match(fallback, /href="https:\/\/aaul\.example\/dashboard\/messages"/);
  const kept = counselorAssignedHtml({ firstName: 'A', counselorName: 'C', messagesUrl: 'https://aaul.example/messages?x=1&y=2', branding: AAUL_BRANDING });
  assert.match(kept, /href="https:\/\/aaul\.example\/messages\?x=1&amp;y=2"/);
});
