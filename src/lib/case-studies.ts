/**
 * Helpers for the case study pages (content lives in src/config/case-studies.ts).
 */
import type { NavLink } from '../config/site';
import { CONSULT_CTA, CONTACT_FALLBACK, type CaseStudy } from '../config/case-studies';

// Which public pages exist, so the call to action never points at a page that isn't built yet.
const pages = Object.keys(import.meta.glob('../pages/**/*.astro'));
const pageExists = (path: string) => {
  const name = path.replace(/^\//, '') || 'index';
  return pages.some((p) => p === `../pages/${name}.astro` || p === `../pages/${name}/index.astro`);
};

/** The "Schedule a consultation" link: CONSULT_CTA, or the contact form while its page doesn't exist. */
export function consultCta(): NavLink {
  const path = CONSULT_CTA.href.split('#')[0];
  return pageExists(path) ? CONSULT_CTA : { label: CONSULT_CTA.label, href: CONTACT_FALLBACK.href };
}

/** schema.org Article for a case study page, for search engines. */
export function caseStudyJsonLd(c: CaseStudy, origin: string, author: string): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: c.title,
    description: c.summary,
    url: new URL(`/work/${c.slug}`, origin).href,
    author: { '@type': 'Person', name: author },
    publisher: { '@type': 'Person', name: author },
    about: c.services,
  };
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
