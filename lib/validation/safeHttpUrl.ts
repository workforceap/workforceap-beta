import { assertPublicHttpUrl, UnsafeUrlError } from '@/lib/http/safeOutboundFetch';

/**
 * True only for absolute `http:`/`https:` URLs without embedded credentials.
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:` and anything that does
 * not parse. Use for user-supplied links that are stored and later rendered.
 */
export function isHttpOrHttpsUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    !parsed.username &&
    !parsed.password &&
    parsed.hostname.length > 0
  );
}

/**
 * True for public `https:` URLs the server may POST to (no private, loopback,
 * link-local/IMDS or IPv6-literal hosts). Use for URLs the server fetches.
 */
export function isPublicHttpsUrl(value: string): boolean {
  try {
    const parsed = assertPublicHttpUrl(value.trim(), { httpsOnly: true });
    return !parsed.username && !parsed.password;
  } catch (error) {
    if (error instanceof UnsafeUrlError) return false;
    throw error;
  }
}
