import test from 'node:test';
import assert from 'node:assert/strict';
import { employerVerifyEmailHtml } from './employer-verify-email';

test('escapes untrusted contact name', () => {
  const html = employerVerifyEmailHtml({
    contactName: '<img src=x onerror=1>',
    verifyUrl: 'https://www.workforceap.org/verify?token=abc',
  });
  assert.doesNotMatch(html, /<img /);
  assert.match(html, /Hi &lt;img src=x onerror=1&gt;,/);
  assert.match(html, /href="https:\/\/www\.workforceap\.org\/verify\?token=abc"/);
});

test('currently lets a javascript: verifyUrl through escapeHtml (pinned)', () => {
  const html = employerVerifyEmailHtml({
    contactName: 'Jordan Lee',
    verifyUrl: 'javascript:alert(1)',
  });
  assert.match(html, /href="javascript:alert\(1\)"/);
  assert.doesNotMatch(html, /<script>/);
});
