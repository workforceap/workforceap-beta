import { z } from 'zod';
import { isHttpOrHttpsUrl } from '@/lib/validation/safeHttpUrl';

const HTTP_URL_MESSAGE = 'Enter a valid http(s) URL';

/**
 * Zod helper for stored/rendered links. `z.string().url()` accepts
 * `javascript:` and other non-http(s) schemes; this only allows absolute
 * http(s) URLs without credentials.
 */
export function httpUrl(max = 2000) {
  return z
    .string()
    .trim()
    .max(max)
    .refine((value) => isHttpOrHttpsUrl(value), HTTP_URL_MESSAGE);
}

/** Optional/nullable link field. Blank strings stay blank so callers can clear. */
export function optionalHttpUrl(max = 2000) {
  return z
    .union([httpUrl(max), z.literal(''), z.null()])
    .optional();
}
