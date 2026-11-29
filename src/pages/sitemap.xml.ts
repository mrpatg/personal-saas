import type { APIRoute } from 'astro';
import { site } from '../config/site';

/** The public pages from `site.seo.pages`, for search engines. */
export const GET: APIRoute = ({ url }) => {
  const urls = site.seo.pages.map((p) => `  <url><loc>${new URL(p, url.origin).href}</loc></url>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
};
