/**
 * #2937: the session packet email prints the portal URL as an href and as the
 * link text. A non-http(s) URL must never reach the href.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sessionPacketHtml, SESSION_PACKET_PORTAL_PATH } from './session-packet';

const FALLBACK = `https://www.workforceap.org${SESSION_PACKET_PORTAL_PATH}`;

function render(portalUrl: string) {
  return sessionPacketHtml({
    firstName: '<script>alert(1)</script>',
    counselorName: '<b>Jordan</b>',
    sessionDate: 'Dec 1, 2026',
    sections: [
      { title: '<i>Resume</i>', contextLine: '<img src=x onerror=1>', body: 'Line 1\n<script>x</script>' },
      { title: 'Interview', body: '', asList: { items: [{ heading: '<u>Q1</u>', tip: '<b>tip</b>' }] } },
    ],
    portalUrl,
  });
}

describe('sessionPacketHtml', () => {
  it('escapes member, counselor and section text', () => {
    const html = render(FALLBACK);
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img '));
    assert.ok(html.includes('Hi &lt;script&gt;alert(1)&lt;/script&gt;,'));
    assert.ok(html.includes('&lt;b&gt;Jordan&lt;/b&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
    assert.ok(html.includes('&lt;u&gt;Q1&lt;/u&gt;'));
  });

  it('keeps a real portal URL, including a tenant domain', () => {
    const url = `https://aaul.example.com${SESSION_PACKET_PORTAL_PATH}?from=packet&id=1`;
    const html = render(url);
    const escaped = `https://aaul.example.com${SESSION_PACKET_PORTAL_PATH}?from=packet&amp;id=1`;
    assert.ok(html.includes(`href="${escaped}"`));
    assert.ok(html.includes(`>${escaped}</a>`));
  });

  for (const unsafe of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>alert(1)</script>', '//evil.test/x']) {
    it(`replaces an unsafe portal URL ${JSON.stringify(unsafe)} with My AI results`, () => {
      const html = render(unsafe);
      assert.ok(!/href="\s*(?:javascript|data):/i.test(html));
      assert.ok(!html.includes('evil.test'));
      assert.ok(html.includes(`href="${FALLBACK}"`));
      assert.ok(html.includes(`>${FALLBACK}</a>`));
    });
  }

  it('cannot break out of the href with quotes', () => {
    const html = render('https://evil.test/" onclick="alert(1)');
    assert.ok(!html.includes('onclick="'));
    assert.ok(html.includes('href="https://evil.test/%22%20onclick=%22alert(1)"'));
  });
});
