import type { APIRoute } from 'astro';
import { site } from '../config/site';

/** Favicon built from the site config: the monogram on the accent color. */
export const prerender = true;

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const GET: APIRoute = () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="6" fill="${escape(site.colors.light.primary)}"/>
  <text x="16" y="21.5" text-anchor="middle" font-family="Open Sans, Segoe UI, Helvetica, Arial, sans-serif" font-size="${site.monogram.length > 2 ? 11 : 14}" font-weight="700" fill="${escape(site.colors.light.primaryForeground)}">${escape(site.monogram)}</text>
</svg>`;
  return new Response(svg, { headers: { 'content-type': 'image/svg+xml' } });
};
