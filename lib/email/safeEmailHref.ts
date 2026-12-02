/**
 * Scheme-safe URLs for email `href` attributes.
 *
 * `escapeHtml` stops attribute breakout but not `javascript:` / `data:` /
 * `vbscript:` links. These helpers accept only absolute `http:`/`https:` URLs
 * without credentials and fall back to a validated site URL otherwise.
 * Callers still wrap the result in `escapeHtml(...)` inside `href="..."`.
 *
 * Pure module (no `server-only`) so it loads under both Next.js and `node --test`.
 */

const HARD_FALLBACK_SITE_URL = 'https://www.workforceap.org';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function parseSafeHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  // Protocol-relative and relative inputs are never treated as absolute.
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  return parsed;
}

function baseFromUrl(parsed: URL): string {
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

function defaultSiteBase(): string {
  const fromEnv = parseSafeHttpUrl(process.env.NEXT_PUBLIC_SITE_URL);
  return fromEnv ? baseFromUrl(fromEnv) : HARD_FALLBACK_SITE_URL;
}

/** Validated site base URL (no trailing slash); hostile env values fall back to workforceap.org. */
export const DEFAULT_EMAIL_SITE_URL: string = defaultSiteBase();

/**
 * Base URL safe to extend with `/${path}`: validated `http(s)` origin + path,
 * no query, fragment, credentials or trailing slash.
 */
export function safeEmailBaseUrl(rawBase: string | null | undefined, fallback?: string): string {
  const parsed = parseSafeHttpUrl(rawBase);
  if (parsed) return baseFromUrl(parsed);
  const parsedFallback = parseSafeHttpUrl(fallback);
  if (parsedFallback) return baseFromUrl(parsedFallback);
  return defaultSiteBase();
}

/**
 * Canonical absolute `http(s)` URL for an email link. Anything else (other
 * schemes, relative or protocol-relative URLs, credentials, control chars)
 * returns the validated `fallback`, or the site root when that is unsafe too.
 */
export function safeEmailHref(rawUrl: string | null | undefined, fallback?: string): string {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (parsed) return parsed.href;
  const parsedFallback = parseSafeHttpUrl(fallback);
  if (parsedFallback) return parsedFallback.href;
  return `${defaultSiteBase()}/`;
}
