/**
 * Case studies: one landing page each at /work/<slug>, listed at /work and
 * in /sitemap.xml. Every page ends in a call to book a consultation.
 *
 * To add a case study, add an entry to `caseStudies` below. Nothing else needs
 * to change. Only state numbers the client would agree with, and only name the
 * client (`client.name`) with their permission; otherwise describe them
 * (`client.description`) and leave the name out.
 */
import type { NavLink } from './site';

export interface CaseStudy {
  /** URL part: /work/<slug>. Describe the problem, not the client, so it can stay the same if the name is added later. */
  slug: string;
  /** <title> and the heading on cards. */
  title: string;
  /** Search and link-preview description, one or two sentences. */
  summary: string;
  /** Small label above the headline, e.g. "WordPress performance". */
  eyebrow: string;
  /** Big headline: the outcome, in the visitor's words. */
  headline: string;
  /** One-paragraph intro under the headline. */
  intro: string;
  client: {
    /** Client's name, shown only with their permission. null keeps them anonymous. */
    name: string | null;
    /** How to describe them when anonymous, e.g. "A West Virginia news site". */
    description: string;
    /** Link to their site (only used when `name` is set). */
    url?: string;
  };
  /** Short tags for the kind of work, e.g. ["WordPress", "Page speed"]. */
  services: string[];
  /** Headline outcomes. Keep `value` short ("Back", "30k", "95"). */
  results: { value: string; label: string }[];
  /** The story, in order: the problem, what I found, what I did, the result. */
  sections: { heading: string; paragraphs?: string[]; bullets?: string[] }[];
  /** Optional proof: screenshots in public/ (e.g. PageSpeed before/after, a traffic chart). */
  images?: { src: string; alt: string; caption?: string }[];
  /** Optional quote from the client. */
  quote?: { text: string; author: string };
  /** "Sound familiar?" signs that the visitor has the same problem. */
  signs: { heading: string; items: string[] };
  /** The closing call to action. The button goes to CONSULT_CTA. */
  cta: { heading: string; body: string };
}

/**
 * Where "Schedule a consultation" goes: the paid consultation on the Services
 * page. Until that page exists, case studies fall back to the contact form
 * (see consultCta()).
 */
export const CONSULT_CTA: NavLink = { label: 'Schedule a consultation', href: '/services#consult' };
/** Secondary link under the button, for visitors who'd rather write first. */
export const CONTACT_FALLBACK: NavLink = { label: 'Or send me a message', href: '/#contact' };

export const caseStudies: CaseStudy[] = [
  {
    slug: 'wordpress-speed-traffic-recovery',
    title: 'Bringing a WordPress news site back into Google',
    summary:
      'A West Virginia news site lost nearly all its traffic after Google ranked it down for slow page speed. Cutting plugin bloat and fixing performance brought it back into Google and Google News.',
    eyebrow: 'Case study · WordPress performance',
    headline: 'From nearly zero visitors back to tens of thousands a day.',
    intro:
      'A busy West Virginia news site had been ranked down by Google for failing page-speed checks, and its traffic had all but disappeared. I trimmed the WordPress site back to what it needed, fixed what was slowing it down, and Google picked it back up.',
    client: {
      name: null,
      description: 'A West Virginia news and travel site',
      url: undefined,
    },
    services: ['WordPress', 'Page speed', 'Plugin cleanup', 'Search visibility'],
    results: [
      { value: 'Near zero', label: 'daily visitors when I started' },
      { value: 'Passing', label: 'Google page-speed checks after the cleanup' },
      { value: 'Tens of thousands', label: 'daily readers again, with Google News traffic back' },
    ],
    sections: [
      {
        heading: 'The problem',
        paragraphs: [
          'Most of the site’s readers came from Google, and especially Google News. When Google started ranking the site down for poor page speed, that traffic dried up and the site was close to dead.',
          'I came into it as an inherited WordPress site: years of changes by different people, and nobody left who could say why it had become so slow.',
        ],
      },
      {
        heading: 'What I found',
        bullets: [
          'Several plugins doing the same jobs, each loading its own scripts and styles on every page.',
          'General bloat: features and add-ons that were no longer used but still slowed every page down.',
          'Plugins and WordPress itself behind on updates and patches.',
          'Page-speed problems that Google’s own tests flagged on every visit.',
        ],
      },
      {
        heading: 'What I did',
        bullets: [
          'Audited every plugin and removed the redundant ones, keeping one tool for each job.',
          'Cleared out the bloat the site no longer needed.',
          'Applied the outstanding updates and patches.',
          'Worked through the page-speed report and fixed what it flagged, retesting as I went.',
        ],
      },
      {
        heading: 'The result',
        paragraphs: [
          'The page-speed score came back strong, Google picked the site back up, and its Google News traffic returned. Daily readership climbed from almost nothing back to tens of thousands of readers a day.',
        ],
      },
    ],
    signs: {
      heading: 'Does this sound like your site?',
      items: [
        'Your traffic dropped off and nobody can tell you why.',
        'Google’s PageSpeed Insights shows your site in the red.',
        'Your WordPress site has dozens of plugins and nobody remembers what half of them do.',
        'Pages feel slow on a phone, even on a good connection.',
      ],
    },
    cta: {
      heading: 'Is a slow site costing you visitors?',
      body: 'Book a consultation and we’ll look at your site together. You’ll come away knowing what’s slowing it down, what it would take to fix, and whether it’s worth doing.',
    },
  },
];

export function findCaseStudy(slug: string | undefined): CaseStudy | undefined {
  return caseStudies.find((c) => c.slug === slug);
}

/** Who the case study is about: the client's name when we may use it, otherwise the description. */
export function clientLabel(c: CaseStudy): string {
  return c.client.name ?? c.client.description;
}
