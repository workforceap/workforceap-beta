
export const PAID_APPLY_UTM_SOURCES = [
  'google',
  'google_ads',
  'facebook_ads',
  'tiktok_ads',
] as const;

export type PaidApplyUtmSource = (typeof PAID_APPLY_UTM_SOURCES)[number];

export const UTM_SOURCE_COOKIE = 'utm_source';

/** Set by middleware when `/apply` is served as the paid-traffic variant. */
export const WAP_PAID_APPLY_HEADER = 'x-wap-paid-apply';

/** 30 days */
export const UTM_SOURCE_COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

export function isPaidUtmSource(source: string | null | undefined): source is PaidApplyUtmSource {
  if (!source) return false;
  return (PAID_APPLY_UTM_SOURCES as readonly string[]).includes(source.toLowerCase());
}

type SearchParamsLike = { utm_source?: string | string[] };

export function resolvePaidApplyUtmSource(
  searchParams: SearchParamsLike,
  cookieValue?: string | null
): PaidApplyUtmSource | null {
  const fromQuery =
    typeof searchParams.utm_source === 'string'
      ? searchParams.utm_source
      : Array.isArray(searchParams.utm_source)
        ? searchParams.utm_source[0]
        : undefined;
  const candidate = (fromQuery ?? cookieValue ?? '').trim();
  if (!isPaidUtmSource(candidate)) return null;
  return candidate.toLowerCase() as PaidApplyUtmSource;
}

