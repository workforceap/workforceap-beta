import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_EMAIL_SITE_URL, safeEmailBaseUrl, safeEmailHref } from './safeEmailHref';

const ROOT = `${DEFAULT_EMAIL_SITE_URL}/`;

const HOSTILE = [
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  'JaVaScRiPt:alert(1)',
  '  javascript:alert(1)',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  '\u0000javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
  'blob:https://www.workforceap.org/abc',
  'mailto:x@example.com',
  '//evil.example/x',
  '/relative/path',
  'https://user:pass@example.com/',
  'https://user@example.com/',
  'not a url',
  '',
  '   ',
];

describe('safeEmailHref', () => {
  it('keeps http and https URLs with query strings and fragments', () => {
    assert.equal(
      safeEmailHref('https://www.workforceap.org/admin/command-center?queue=applications#top'),
      'https://www.workforceap.org/admin/command-center?queue=applications#top',
    );
    assert.equal(safeEmailHref('http://localhost:3000/dashboard'), 'http://localhost:3000/dashboard');
    assert.equal(safeEmailHref('https://aaul.example/admin/messages'), 'https://aaul.example/admin/messages');
    assert.equal(safeEmailHref('  https://aaul.example/x  '), 'https://aaul.example/x');
  });

  for (const input of HOSTILE) {
    it(`falls back to the site root for ${JSON.stringify(input)}`, () => {
      assert.equal(safeEmailHref(input), ROOT);
    });
  }

  it('falls back for null, undefined and non-strings', () => {
    assert.equal(safeEmailHref(null), ROOT);
    assert.equal(safeEmailHref(undefined), ROOT);
    assert.equal(safeEmailHref(42 as unknown as string), ROOT);
  });

  it('uses a valid fallback and rejects a hostile one', () => {
    assert.equal(safeEmailHref('javascript:alert(1)', 'https://aaul.example'), 'https://aaul.example/');
    assert.equal(safeEmailHref('javascript:alert(1)', 'javascript:alert(2)'), ROOT);
    assert.equal(safeEmailHref('javascript:alert(1)', '//evil.example'), ROOT);
    assert.doesNotMatch(safeEmailHref('javascript:alert(1)', 'javascript:alert(2)'), /null|javascript/i);
  });

  it('percent-encodes quotes and spaces so the value cannot break out of href', () => {
    const out = safeEmailHref('https://evil.test/" onclick="alert(1)');
    assert.equal(out, 'https://evil.test/%22%20onclick=%22alert(1)');
    assert.ok(!out.includes('"'));
    assert.ok(!out.includes(' '));
  });

  it('site default is an absolute https or http URL without a trailing slash', () => {
    assert.match(DEFAULT_EMAIL_SITE_URL, /^https?:\/\/[^/]+/);
    assert.doesNotMatch(DEFAULT_EMAIL_SITE_URL, /\/$/);
  });
});

describe('safeEmailBaseUrl', () => {
  it('keeps the origin and path and strips trailing slashes, query and fragment', () => {
    assert.equal(safeEmailBaseUrl('https://www.workforceap.org/admin/members'), 'https://www.workforceap.org/admin/members');
    assert.equal(safeEmailBaseUrl('https://aaul.example/'), 'https://aaul.example');
    assert.equal(safeEmailBaseUrl('https://aaul.example/admin///'), 'https://aaul.example/admin');
    assert.equal(safeEmailBaseUrl('https://aaul.example/admin?x=1#y'), 'https://aaul.example/admin');
  });

  for (const input of HOSTILE) {
    it(`falls back to the site base for ${JSON.stringify(input)}`, () => {
      assert.equal(safeEmailBaseUrl(input), DEFAULT_EMAIL_SITE_URL);
    });
  }

  it('uses a valid fallback and rejects a hostile one', () => {
    assert.equal(safeEmailBaseUrl(null, 'https://aaul.example/'), 'https://aaul.example');
    assert.equal(safeEmailBaseUrl(undefined, 'javascript:alert(2)'), DEFAULT_EMAIL_SITE_URL);
  });
});
