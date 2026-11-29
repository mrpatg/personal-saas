import type { APIRoute } from 'astro';
import { PRIVATE_PATHS } from '../lib/seo';

/** Lets search engines index the public pages only. Preview builds (*.workers.dev) are kept out entirely. */
export const GET: APIRoute = ({ url }) => {
  const preview = url.hostname.endsWith('.workers.dev');
  const lines = preview
    ? ['User-agent: *', 'Disallow: /']
    : ['User-agent: *', ...PRIVATE_PATHS.map((p) => `Disallow: ${p}`), '', `Sitemap: ${url.origin}/sitemap.xml`];
  return new Response(lines.join('\n') + '\n', { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
};
