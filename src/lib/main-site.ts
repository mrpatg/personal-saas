/**
 * "Portal only" mode: when the public marketing site (home page, case
 * studies, services) lives somewhere else, e.g. the portal runs at
 * portal.example.com and the personal site at example.com.
 *
 * Set MAIN_SITE_URL in wrangler.jsonc (e.g. "https://example.com") to turn it
 * on. Then this app:
 * - sends "/" to sign-in (or the signed-in user's home),
 * - forwards the marketing pages (MARKETING_PATHS) to the same path there,
 * - points public links to the home page, contact form and services there,
 * - keeps serving /privacy, /terms, /thanks (in-flight purchases) and the portal.
 * Leave it empty and this app serves its own marketing pages, as before.
 *
 * Nothing changes on a request whose host already is the main site's host,
 * so setting the variable before DNS moves can't cause a redirect loop.
 * Pure functions (no Cloudflare imports) so tests/main-site.spec.ts can run them.
 */

/** Marketing pages that belong to the main site in portal-only mode. */
export const MARKETING_PATHS = ['/work', '/services', '/buy'];

function startsWithPath(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** The main site's host name (lowercase, no port), or '' when MAIN_SITE_URL is empty or invalid. */
export function mainSiteHost(mainSite: string): string {
  try {
    return mainSite.trim() ? new URL(mainSite.trim()).hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** The main site's URL when portal-only mode applies to this request, else null. */
export function mainSiteFor(requestUrl: URL, mainSite: string): URL | null {
  const raw = mainSite.trim();
  if (!raw) return null;
  let main: URL;
  try {
    main = new URL(raw);
  } catch {
    return null;
  }
  if (main.protocol !== 'https:' && main.protocol !== 'http:') return null;
  if (main.host.toLowerCase() === requestUrl.host.toLowerCase()) return null;
  return main;
}

/**
 * Where a marketing page request goes in portal-only mode, or null to serve
 * it here. Page visits get a permanent redirect to the same path; form posts
 * (e.g. an old "Buy" button) get a 303 so the browser follows with a GET.
 */
export function marketingRedirect(requestUrl: URL, method: string, mainSite: string): { location: string; status: 301 | 303 } | null {
  const main = mainSiteFor(requestUrl, mainSite);
  if (!main) return null;
  const path = requestUrl.pathname;
  if (!MARKETING_PATHS.some((p) => startsWithPath(path, p))) return null;
  const location = new URL(path + requestUrl.search, main.origin).href;
  return { location, status: method === 'GET' || method === 'HEAD' ? 301 : 303 };
}

/**
 * A public link, pointed at the main site when it's one of its pages ("/",
 * "/#contact", "/services#consult", "/work/x"). Other links (/login,
 * /privacy, /terms, full URLs, mailto:) are returned unchanged.
 */
export function publicHref(href: string, requestUrl: URL, mainSite: string): string {
  const main = mainSiteFor(requestUrl, mainSite);
  if (!main || !href.startsWith('/') || href.startsWith('//')) return href;
  const path = href.split(/[?#]/)[0];
  const isHome = path === '/' || path === '';
  if (!isHome && !MARKETING_PATHS.some((p) => startsWithPath(path, p))) return href;
  return new URL(href, main.origin).href;
}
