import test from 'node:test';
import assert from 'node:assert/strict';
import { counselorAssignedHtml } from './counselor-assigned';

test('escapes untrusted member and counselor names', () => {
  const html = counselorAssignedHtml({
    firstName: '<img src=x onerror=1>',
    counselorName: '<b>Jordan</b>',
    messagesUrl: 'https://www.workforceap.org/dashboard/messages',
  });
  assert.doesNotMatch(html, /<img /);
  assert.doesNotMatch(html, /<b>Jordan<\/b>/);
  assert.match(html, /Hi &lt;img src=x onerror=1&gt;,/);
  assert.match(html, /&lt;b&gt;Jordan&lt;\/b&gt;/);
  assert.match(html, /href="https:\/\/www\.workforceap\.org\/dashboard\/messages"/);
});

test('currently lets a javascript: messagesUrl through escapeHtml (pinned)', () => {
  const html = counselorAssignedHtml({
    firstName: 'Pat',
    counselorName: 'Jordan Lee',
    messagesUrl: 'javascript:alert(1)',
  });
  assert.match(html, /href="javascript:alert\(1\)"/);
  assert.doesNotMatch(html, /<script>/);
});
