import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { memberComeBackHtml, memberComeBackSubject } from './member-come-back';

const HOSTILE_HREFS = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', '//evil.example/x'];

describe('memberComeBackHtml', () => {
  it('names the counselor and links the next-best action', () => {
    const html = memberComeBackHtml({
      firstName: 'Ana',
      counselorName: 'Jordan',
      nextBestActionUrl: 'https://www.workforceap.org/dashboard/program?step=2',
      nextBestActionLabel: 'Finish your course',
    });
    assert.ok(html.includes('Hi Ana,'));
    assert.ok(html.includes('Jordan has a question for you'));
    assert.ok(html.includes('href="https://www.workforceap.org/dashboard/program?step=2"'));
    assert.ok(html.includes('>Finish your course</a>'));
    assert.equal(memberComeBackSubject('Jordan'), 'Jordan has a question for you');
  });

  it('escapes names, label and attribute breakout in the URL', () => {
    const html = memberComeBackHtml({
      firstName: '<script>x</script>',
      counselorName: '<img src=x onerror=1>',
      nextBestActionUrl: 'https://evil.test/" onclick="alert(1)',
      nextBestActionLabel: '<svg onload=1>',
    });
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<svg'));
    assert.ok(!html.includes('onclick="alert'));
    assert.ok(html.includes('href="https://evil.test/%22%20onclick=%22alert(1)"'));
  });

  it('replaces an unsafe-scheme next-best-action URL with a safe https link', () => {
    for (const bad of HOSTILE_HREFS) {
      const html = memberComeBackHtml({ firstName: 'Ana', counselorName: 'Jordan', nextBestActionUrl: bad });
      assert.ok(!/javascript:|vbscript:|data:text|\/\/evil\.example/i.test(html), bad);
      assert.ok(/<a href="https:\/\/[^"]+"/.test(html), bad);
    }
  });
});
