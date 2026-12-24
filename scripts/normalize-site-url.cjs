/**
 * Trim NEXT_PUBLIC_SITE_URL before Next inlines it into the build.
 *
 * Production held "https://www.workforceap.org\n". Browsers drop the newline
 * from a link, but the email link checks reject it, so staff emails linked to
 * the homepage instead of the member or queue they named.
 */
function normalizeSiteUrl(env = process.env) {
  const raw = env.NEXT_PUBLIC_SITE_URL;
  if (typeof raw !== 'string') return;
  const clean = raw.trim();
  if (clean) env.NEXT_PUBLIC_SITE_URL = clean;
  else delete env.NEXT_PUBLIC_SITE_URL;
}

module.exports = { normalizeSiteUrl };
