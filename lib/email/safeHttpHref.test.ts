import { describe, expect, it } from 'vitest';

import { escapeSafeEmailHref, safeEmailHttpHref } from './safeHttpHref';

const DEFAULT = 'https://www.workforceap.org/';
const FALLBACK = 'https://www.workforceap.org/counselor';

describe('safeEmailHttpHref', () => {
  it('keeps absolute https and http URLs', () => {
    expect(safeEmailHttpHref('https://www.workforceap.org/dashboard/program')).toBe(
      'https://www.workforceap.org/dashboard/program',
    );
    expect(safeEmailHttpHref('http://localhost:3000/dashboard')).toBe('http://localhost:3000/dashboard');
  });

  it('keeps tenant custom domains', () => {
    expect(safeEmailHttpHref('https://aaul.example.com/dashboard/messages', FALLBACK)).toBe(
      'https://aaul.example.com/dashboard/messages',
    );
  });

  it('trims surrounding whitespace', () => {
    expect(safeEmailHttpHref('  https://www.workforceap.org/a  ')).toBe('https://www.workforceap.org/a');
  });

  it('resolves root-relative paths against the fallback origin', () => {
    expect(safeEmailHttpHref('/dashboard/messages', 'https://aaul.example.com/x/y')).toBe(
      'https://aaul.example.com/dashboard/messages',
    );
    expect(safeEmailHttpHref('/counselor/at-risk', FALLBACK)).toBe('https://www.workforceap.org/counselor/at-risk');
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://www.workforceap.org/uuid',
    'mailto:a@example.com',
    '//evil.test/path',
    '/\\evil.test/path',
    '\\\\evil.test/path',
    'https://user:pass@evil.test/',
    'https://user@evil.test/',
    '',
    '   ',
    'not a url',
    'https://',
    'dashboard/messages',
  ])('rejects %j and returns the fallback', (input) => {
    expect(safeEmailHttpHref(input, FALLBACK)).toBe(FALLBACK);
  });

  it('rejects non-string input at runtime', () => {
    expect(safeEmailHttpHref(undefined as unknown as string, FALLBACK)).toBe(FALLBACK);
    expect(safeEmailHttpHref(null as unknown as string, FALLBACK)).toBe(FALLBACK);
  });

  it('replaces an unsafe or invalid fallback with the WorkforceAP home page', () => {
    expect(safeEmailHttpHref('javascript:alert(1)', 'javascript:alert(2)')).toBe(DEFAULT);
    expect(safeEmailHttpHref('javascript:alert(1)', 'not a url')).toBe(DEFAULT);
    expect(safeEmailHttpHref('javascript:alert(1)', 'https://u:p@evil.test/')).toBe(DEFAULT);
    expect(safeEmailHttpHref('javascript:alert(1)')).toBe(DEFAULT);
    expect(safeEmailHttpHref('/dashboard', 'data:text/html,x')).toBe('https://www.workforceap.org/dashboard');
  });

  it('percent-encodes quotes, spaces and angle brackets so attribute breakout is impossible', () => {
    const out = safeEmailHttpHref('https://evil.test/" onclick="alert(1)<b>');
    expect(out).toBe('https://evil.test/%22%20onclick=%22alert(1)%3Cb%3E');
    expect(out).not.toMatch(/["<> ]/);
  });
});

describe('escapeSafeEmailHref', () => {
  it('HTML-escapes ampersands in query strings', () => {
    expect(escapeSafeEmailHref('https://www.workforceap.org/a?x=1&y=2')).toBe(
      'https://www.workforceap.org/a?x=1&amp;y=2',
    );
  });

  it('escapes single quotes that URL parsing leaves raw', () => {
    expect(escapeSafeEmailHref("https://www.workforceap.org/a?q=it's")).toBe(
      'https://www.workforceap.org/a?q=it%27s',
    );
  });

  it('falls back for javascript: URLs', () => {
    expect(escapeSafeEmailHref('javascript:alert(1)', FALLBACK)).toBe(FALLBACK);
    expect(escapeSafeEmailHref('javascript:alert(1)')).toBe(DEFAULT);
  });
});
