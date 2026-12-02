/**
 * Safe http(s) hrefs for HTML email links.
 *
 * Email bodies interpolate URLs built from tenant domains, env config and
 * caller input. Escaping alone stops attribute breakout but still lets a
 * `javascript:`/`data:` URL through, so every email href goes through
 * {@link safeEmailHttpHref} first and falls back to a known-safe link.
 *
 * Hosts are not pinned: tenant orgs send links on their own custom domains.
 */

import { escapeHtml } from '@/lib/email/escapeHtml';

const DEFAULT_FALLBACK = 'https://www.workforceap.org/';

/** The URL parser silently drops ASCII tab/newline anywhere in the input. */
const URL_STRIPPED_CHARS = /[\t\n\r]/g;

function parseHttpUrl(value: string, base?: string): URL | null {
  let parsed: URL;
  try {
    parsed = base === undefined ? new URL(value) : new URL(value, base);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed;
}

/**
 * Return a canonical absolute http(s) URL for `url`, or a safe fallback.
 *
 * Accepts absolute http(s) URLs and root-relative paths (resolved against the
 * fallback's origin). Rejects every other scheme, protocol-relative URLs and
 * URLs carrying userinfo credentials. The result is `URL#href`, so raw quotes,
 * spaces and angle brackets are percent-encoded.
 */
export function safeEmailHttpHref(url: string, fallback: string = DEFAULT_FALLBACK): string {
  const safeFallback = parseHttpUrl(String(fallback ?? '').trim())?.href ?? DEFAULT_FALLBACK;

  const trimmed = String(url ?? '').trim();
  const normalized = trimmed.replace(URL_STRIPPED_CHARS, '');
  if (!normalized) return safeFallback;

  // Protocol-relative ("//host", "/\host": the parser treats "\" as "/").
  if (/^[\\/]{2}/.test(normalized)) return safeFallback;

  if (normalized.startsWith('/')) {
    const base = new URL(safeFallback);
    const resolved = parseHttpUrl(trimmed, base.origin);
    if (!resolved || resolved.origin !== base.origin) return safeFallback;
    return resolved.href;
  }

  return parseHttpUrl(trimmed)?.href ?? safeFallback;
}

/** {@link safeEmailHttpHref}, HTML-escaped for a double-quoted `href` attribute. */
export function escapeSafeEmailHref(url: string, fallback?: string): string {
  return escapeHtml(safeEmailHttpHref(url, fallback));
}
