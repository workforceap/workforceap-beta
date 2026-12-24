import { readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

/** Route templates of every API handler in the checkout, such as `/api/admin/members/[id]/notes`. */
export function apiRouteTemplates(root = process.cwd()) {
  return readdirSync(join(root, 'app', 'api'), { recursive: true })
    .map((file) => String(file).split(sep).join('/'))
    .filter((file) => /(^|\/)route\.tsx?$/.test(file))
    .map((file) => `/api/${file.replace(/\/?route\.tsx?$/, '')}`)
    .sort();
}

const isDynamic = (segment) => segment.startsWith('[');

function templateMatches(template, path) {
  const wanted = template.split('/');
  const actual = path.split('/');
  const catchAll = wanted.findIndex((segment) => segment.includes('...'));
  if (catchAll >= 0 ? actual.length < catchAll : actual.length !== wanted.length) return false;
  return wanted.every((segment, i) => isDynamic(segment) || segment === actual[i]);
}

/**
 * Says which write was blocked without repeating anything from the URL: a route
 * template from this repository, or only the host of another site.
 */
export function describeBlockedWrite(requestUrl, trustedOrigin, templates) {
  let url;
  try {
    url = new URL(String(requestUrl));
  } catch {
    return 'invalid_url';
  }
  if (url.origin !== trustedOrigin) return `external:${url.host.slice(0, 120)}`;
  const path = url.pathname.replace(/\/$/, '') || '/';
  if (!path.startsWith('/api/')) return 'page';
  // A literal route wins over a dynamic one, as it does in Next.js.
  const matches = templates.filter((template) => templateMatches(template, path));
  matches.sort((a, b) => a.split('/').filter(isDynamic).length - b.split('/').filter(isDynamic).length);
  return matches[0] ?? 'unknown_api_route';
}
