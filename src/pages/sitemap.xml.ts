import type { APIRoute } from 'astro';
import { site } from '../config/site';
import { env } from 'cloudflare:workers';
import { caseStudies } from '../config/case-studies';
import { mainSiteFor, publicHref } from '../lib/main-site';

/**
 * The public pages from `site.seo.pages` plus every case study, for search
 * engines. In portal-only mode (MAIN_SITE_URL) only the pages still served
 * here are listed; the main site has its own sitemap.
 */
export const GET: APIRoute = ({ url }) => {
  const mainSite = String(env.MAIN_SITE_URL ?? '');
  const all = [...site.seo.pages, ...(caseStudies.length ? ['/work', ...caseStudies.map((c) => `/work/${c.slug}`)] : [])];
  const paths = mainSiteFor(url, mainSite) ? all.filter((p) => publicHref(p, url, mainSite) === p) : all;
  const urls = paths.map((p) => `  <url><loc>${new URL(p, url.origin).href}</loc></url>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
};
