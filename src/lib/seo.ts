/**
 * Search engine helpers: structured data for the home page, robots.txt and
 * the sitemap. Everything comes from `site` in src/config/site.ts.
 */
import { site } from '../config/site';

/** schema.org ProfessionalService for the home page, so search engines know who, what and where. */
export function businessJsonLd(origin: string): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'ProfessionalService',
    name: site.owner,
    description: site.description,
    url: `${origin}/`,
    email: site.contactEmail,
    address: { '@type': 'PostalAddress', addressLocality: site.seo.locality, addressRegion: site.seo.region, addressCountry: site.seo.country },
    areaServed: site.seo.areaServed.map((name) => ({ '@type': 'Place', name })),
    founder: { '@type': 'Person', name: site.owner, ...(site.home.about.photo ? { image: new URL(site.home.about.photo, origin).href } : {}) },
    ...(site.home.about.photo ? { image: new URL(site.home.about.photo, origin).href } : {}),
    knowsAbout: site.home.services.items.map((s) => s.title),
  };
  // Escape "<" so the JSON can't close the <script> tag early.
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

/** Private areas that search engines shouldn't crawl. */
export const PRIVATE_PATHS = ['/admin', '/app', '/api', '/media', '/login', '/setup', '/forgot-password', '/reset-password', '/buy', '/thanks'];
