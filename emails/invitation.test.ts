import test from 'node:test';
import assert from 'node:assert/strict';
import { invitationHtml } from './invitation';

const HOSTILE_HREFS = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', '//evil.example/x'];

test('omits the personal message and login code when they are absent', () => {
  const html = invitationHtml({
    inviterName: 'Jordan Lee',
    role: 'counselor',
  });
  assert.match(html, /Jordan Lee has invited you to join WorkforceAP/);
  assert.match(html, /Your role:<\/strong> counselor/);
  assert.doesNotMatch(html, /<em>/);
  assert.doesNotMatch(html, /Your login code/);
});

test('escapes untrusted inviter, role, personal message, login code and invite path', () => {
  const html = invitationHtml({
    inviterName: '<img src=x onerror=1>',
    role: '<script>admin</script>',
    personalMessage: '" onclick="alert(1)',
    loginCode: '<b>12-34</b>',
    branding: {
      orgId: 'org-x',
      name: '<svg onload=1>',
      logoUrl: 'https://cdn.example/x.png',
      primaryColor: '#0066ff',
      supportEmail: 'ops@example.org',
      domain: 'https://evil.example/" onclick="alert(1)',
      domainLabel: 'evil.example',
    },
  });
  assert.doesNotMatch(html, /<img /);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<svg /);
  assert.doesNotMatch(html, /<b>12-34<\/b>/);
  assert.doesNotMatch(html, /onclick="alert/);
  assert.match(html, /&lt;img src=x onerror=1&gt; has invited you to join &lt;svg onload=1&gt;/);
  assert.match(html, /Your role:<\/strong> &lt;script&gt;admin&lt;\/script&gt;/);
  assert.match(html, /&quot; onclick=&quot;alert\(1\)/);
  assert.match(html, /&lt;b&gt;12-34&lt;\/b&gt;/);
  assert.match(
    html,
    /href="https:\/\/evil\.example\/%22%20onclick=%22alert\(1\)\/invite"/,
  );
});

const brandingWithDomain = (domain: string) => ({
  orgId: 'org-x',
  name: 'Org',
  logoUrl: 'https://cdn.example/x.png',
  primaryColor: '#0066ff',
  supportEmail: 'ops@example.org',
  domain,
  domainLabel: 'org.example',
});

test('falls back to the WorkforceAP invite path when the branding domain has an unsafe scheme', () => {
  for (const domain of HOSTILE_HREFS) {
    const html = invitationHtml({ inviterName: 'Jordan', role: 'member', loginCode: 'ABCD-1234', branding: brandingWithDomain(domain) });
    assert.doesNotMatch(html, /href="(?!https?:\/\/)/i, domain);
    assert.doesNotMatch(html, /javascript:|vbscript:|data:text/i, domain);
    assert.match(html, /href="https:\/\/[^"]+\/invite">/, domain);
  }
});

test('keeps a white-label tenant domain in the invite path', () => {
  const html = invitationHtml({ inviterName: 'Jordan', role: 'member', loginCode: 'ABCD-1234', branding: brandingWithDomain('https://aaul.example/') });
  assert.match(html, /href="https:\/\/aaul\.example\/invite">https:\/\/aaul\.example\/invite<\/a>/);
});
