/**
 * Site configuration — the ONLY place business-specific details live.
 *
 * To reuse this codebase for a new SaaS, edit this file (and the Worker /
 * database names in wrangler.jsonc). Pages, layouts and components must read
 * names, copy and colors from here instead of hardcoding them.
 */

export interface NavLink {
  label: string;
  href: string;
}

export interface Palette {
  /** Main brand color: buttons, links, logo. Links use it as text, so keep it readable on `canvas`. */
  primary: string;
  /** Text shown on top of the primary color. */
  primaryForeground: string;
  /** Page background. */
  canvas: string;
  /** Cards and panels, a step lighter (light mode) or raised (dark mode) from the canvas. */
  surface: string;
  /** Main text color. */
  ink: string;
}

export interface SiteConfig {
  /** The business behind the site. Shown in the header, footer and page titles. */
  owner: string;
  /** Short monogram (1–3 letters) used as the header logo and favicon. */
  monogram: string;
  /** What this app is called, e.g. "Client Portal". Shown next to the owner. */
  name: string;
  /** One-line summary used in meta tags and as the home page subheading. */
  tagline: string;
  /** One line on what the business does. */
  description: string;
  /** Public contact address shown to clients. */
  contactEmail: string;
  /** Billing currency (ISO 4217 code, e.g. "USD") and the locale money is formatted in. */
  currency: string;
  locale: string;
  /** IANA time zone used to show times, e.g. in the activity log. */
  timeZone: string;
  /** Outgoing email (sent through Resend; the domain must be verified there). */
  email: {
    /** Sender, e.g. 'Jane Doe <portal@example.com>'. */
    from: string;
    /** Where client replies go. */
    replyTo: string;
    /** Where notices for the admin go (e.g. a client commented on a task). */
    adminNotify: string;
    /** Blind-copy `adminNotify` on invoice emails sent to clients, so you keep a copy. */
    copyInvoicesToAdmin: boolean;
  };
  /** Invoice details. */
  billing: {
    /** Name shown in the invoice's "From" block (usually the business name). */
    from: string;
    /** Your address lines under "From". Empty array to leave out. */
    address: string[];
    /** Invoice numbers are prefix + a running number, e.g. "INV-1001". */
    invoicePrefix: string;
    firstInvoiceNumber: number;
    /** Days from the issue date to the due date on new invoices. */
    paymentTermsDays: number;
    /** Default tax rate in percent for new invoices (0 for none). */
    defaultTaxRate: number;
    /** How to pay, shown on every invoice (until online payment is set up). */
    paymentInstructions: string;
    /** Small print at the bottom of every invoice. */
    footer: string;
  };
  /**
   * Theme colors (any CSS color), one palette for light mode and one for dark.
   * Visitors follow their device's setting until they pick Light or Dark with
   * the switch in the header (see src/lib/theme.ts). The colors become CSS
   * variables and Tailwind colors: `bg-primary`, `text-primary-foreground`,
   * `bg-canvas`, `bg-surface`, `text-ink`. Tints such as `muted`, `line` and
   * `primary-soft` are derived automatically. Emails and printed invoices
   * always use the light palette.
   */
  colors: {
    light: Palette;
    dark: Palette;
  };
  /** Main navigation links. */
  nav: NavLink[];
  /** The highlighted button in the header. */
  cta: NavLink;
  /** Search engines and link previews. */
  seo: {
    /** Full <title> of the home page: what you do, where, and your name. */
    homeTitle: string;
    /** Where you're based (shown to search engines; leave out the street). */
    locality: string;
    region: string;
    country: string;
    /** Towns and areas you serve, for search engines' local results. */
    areaServed: string[];
    /** Public pages listed in /sitemap.xml. */
    pages: string[];
  };
  /** Headline on the sign-in pages' brand panel. */
  portalHeadline: string;
  /** Public home page copy. Each section is left out when its list is empty. */
  home: {
    eyebrow: string;
    headline: string;
    intro: string;
    /** Main call to action in the hero (usually a link to the contact form, "#contact"). */
    cta: NavLink;
    /** "Sound familiar?" situations the ideal client recognises. */
    problems: { heading: string; items: string[] };
    /** What you offer, written as outcomes. */
    services: { heading: string; intro: string; items: { title: string; body: string }[] };
    /** Short, anonymised examples of past work. `result` is an optional headline number; `caseStudy` is the slug of its full write-up in src/config/case-studies.ts. */
    work: { heading: string; items: { title: string; body: string; result?: { value: string; label: string }; caseStudy?: string }[] };
    /** How working together goes, in a few steps. */
    steps: { heading: string; items: { title: string; body: string }[] };
    /** A short personal introduction. `photo` is a path in public/, or null for the monogram. */
    about: { heading: string; paragraphs: string[]; photo: string | null };
    /** The contact form at the bottom of the page (#contact). Messages are emailed to `email.adminNotify`. */
    contact: { heading: string; intro: string; area: string; button: string; thanks: string };
  };
  /**
   * Fixed-price offers anyone can buy on /services with Stripe Checkout, no
   * account needed. Each is shown at /services#<slug>; a form posting to
   * /buy/<slug> starts checkout. Empty list hides the page's offers.
   */
  offers: Offer[];
  /** Copy for the /services page. */
  offersPage: { heading: string; intro: string; footnote: string };
  /**
   * Where buyers schedule their time after paying (e.g. a Cal.com or Calendly
   * link). Leave `url` empty and buyers are told you'll email them to schedule.
   */
  booking: { url: string; label: string };
  /** Privacy policy (/privacy) and terms of service (/terms), linked in the footer. */
  legal: {
    /** Date shown as "Last updated", YYYY-MM-DD. */
    updated: string;
    privacy: { intro: string; sections: LegalSection[] };
    terms: { intro: string; sections: LegalSection[] };
  };
  /**
   * Visitor counts. Paste the token from Cloudflare → Web Analytics → your
   * site → "JS snippet" (the `token` value). Cookie-free, so no cookie banner
   * is needed. Empty turns it off. Only public pages are counted.
   */
  analytics: { cloudflareToken: string };
  /**
   * The admin's AI assistant (/admin/assistant). Needs the ANTHROPIC_API_KEY
   * secret. Claude proposes changes as a plan; nothing is written until the
   * admin presses Apply. See src/lib/assistant/.
   */
  assistant: {
    /** Claude model id, e.g. 'claude-opus-5-5' or the cheaper 'claude-sonnet-5-5'. */
    model: string;
    /** How hard the model thinks: 'low', 'medium' or 'high'. Higher costs more. */
    effort: 'low' | 'medium' | 'high';
    /** Stop answering for the rest of the month once this much (in US dollars) is spent. */
    monthlyBudgetUsd: number;
    /** Most changes one plan may hold, and most of them that may be deletions. */
    maxChangesPerPlan: number;
    maxDeletesPerPlan: number;
  };
}

export interface Offer {
  /** Short id used in links: /services#consult, /buy/consult. Don't change it once live. */
  slug: string;
  title: string;
  /** Price in cents, e.g. 15000 for $150.00. */
  priceCents: number;
  /** Shown under the price, e.g. "1 hour, video or phone". */
  unit: string;
  summary: string;
  /** What's included, one short line each. */
  includes: string[];
  /** After paying, show the booking link (site.booking). */
  needsBooking: boolean;
  /** Button text, e.g. "Book a consultation". */
  button: string;
}

export interface LegalSection {
  heading: string;
  paragraphs: string[];
}

const contactEmail = 'patrick@patrickgodbey.com';

export const site: SiteConfig = {
  owner: 'Patrick Godbey',
  monogram: 'PG',
  name: 'Client Portal',
  tagline: 'Project progress, conversations and invoices, all in one place.',
  description: 'One-to-one software consulting and development for small businesses in Beckley and Southern West Virginia, or remotely. Straight answers to hard technical questions.',
  contactEmail,
  currency: 'USD',
  locale: 'en-US',
  timeZone: 'America/New_York',
  email: {
    // Must be on a domain verified in Resend (portal.patrickgodbey.com is).
    from: 'Patrick Godbey <patrick@portal.patrickgodbey.com>',
    replyTo: contactEmail,
    adminNotify: contactEmail,
    copyInvoicesToAdmin: true,
  },
  billing: {
    from: 'Patrick Godbey',
    address: ['218 Roop Drive', 'Mount Hope, WV 25880'],
    invoicePrefix: 'INV-',
    firstInvoiceNumber: 1001,
    paymentTermsDays: 14,
    defaultTaxRate: 0,
    paymentInstructions: `Questions about this invoice? Email ${contactEmail}.`,
    footer: 'Thank you for your business.',
  },
  colors: {
    // "Ember teal": warm aubergine-greys with a teal accent, Open Sans throughout.
    light: {
      primary: '#0e7c74', // deep teal (white text on it, readable as link text)
      primaryForeground: '#ffffff',
      canvas: '#f6f5f3', // warm light grey
      surface: '#ffffff',
      ink: '#1d1820',
    },
    dark: {
      primary: '#2ec4b6', // bright teal
      primaryForeground: '#06201d',
      canvas: '#18141a', // aubergine charcoal
      surface: '#221d26',
      ink: '#f5f1ee',
    },
  },
  nav: [
    { label: 'Services & pricing', href: '/services' },
    { label: 'Work', href: '/#work' },
    { label: 'About', href: '/#about' },
    { label: 'Contact', href: '/#contact' },
  ],
  cta: { label: 'Client login', href: '/login' },
  seo: {
    homeTitle: 'Software Developer & Consultant in Southern West Virginia | Patrick Godbey',
    locality: 'Mount Hope',
    region: 'WV',
    country: 'US',
    areaServed: ['Beckley, WV', 'Mount Hope, WV', 'Oak Hill, WV', 'Fayetteville, WV', 'Southern West Virginia'],
    pages: ['/', '/services', '/privacy', '/terms'],
  },
  portalHeadline: 'Your project, clearly in view.',
  home: {
    eyebrow: 'Software developer & consultant · Southern West Virginia',
    headline: 'Straight answers to hard technical questions.',
    intro:
      'One-to-one software consulting and development for small business owners and entrepreneurs. When you need someone who understands the technology and can explain it in plain English, you get me, not a ticket queue.',
    cta: { label: 'Get in touch', href: '#contact' },
    problems: {
      heading: 'Sound familiar?',
      items: [
        'A developer sent you a quote and you can’t tell if it’s fair.',
        'Something on your site or app broke, and nobody can explain why.',
        'You have an idea, but no real sense of what it takes to build.',
        'You’re about to sign with an agency and want a second opinion.',
      ],
    },
    services: {
      heading: 'How I help',
      intro: 'Whether you’re on your own or leading a team, you get an experienced developer in your corner.',
      items: [
        { title: 'Software consulting', body: 'Talk through what to build or buy, which tools fit your business, and the trade-offs, before any money is spent.' },
        { title: 'Troubleshooting and fixes', body: 'When a website, WordPress site or app is broken or slow, I find the real cause and fix it, or tell you exactly who should.' },
        { title: 'Project scope and estimates', body: 'Turn an idea for software or an app into a clear plan: what a first version needs, roughly what it costs, and what can wait.' },
        { title: 'Tricky technical problems', body: 'A steady second opinion on the decisions that are hard to undo, explained so you can make the call.' },
      ],
    },
    work: {
      heading: 'Recent work',
      items: [
        {
          title: 'Scoping a point-of-sale system',
          body: 'A business owner wanted their own point-of-sale system. I researched the hardware and software options, worked out what a first version really needed, and turned it into an estimate they could make a decision with.',
        },
        {
          title: 'Bringing a website’s traffic back',
          body: 'An inherited WordPress site had lost nearly all of its visitors. I traced it to Google ranking it down for failing page-speed checks, fixed the performance problems, removed redundant plugins and brought the load times down.',
          result: { value: '75k+', label: 'daily active users again, up from near zero' },
          caseStudy: 'wordpress-speed-traffic-recovery',
        },
      ],
    },
    steps: {
      heading: 'How it works',
      items: [
        { title: 'Get in touch', body: 'Tell me what’s going on. A few lines is plenty.' },
        { title: 'Talk it through', body: 'We talk in plain English, and you come away knowing your options.' },
        { title: 'Work together', body: 'If it makes sense to keep going, you get a private client portal with every task, update and invoice in one place.' },
      ],
    },
    about: {
      heading: 'Hi, I’m Patrick.',
      paragraphs: [
        'I’m a software developer and consultant based in Mount Hope, West Virginia. I work with small businesses around Beckley, Oak Hill, Fayetteville and the rest of Southern West Virginia, and remotely with clients anywhere. I’ve worked inside development teams and one-on-one with business owners.',
        'The part I enjoy most is the translation: taking a tangled technical problem and turning it into a decision you can make with confidence.',
      ],
      photo: '/about-photo.jpg',
    },
    contact: {
      heading: 'Let’s talk',
      intro: 'Tell me a little about your business and what you’re stuck on. I read every message myself and reply personally.',
      area: 'Remote anywhere, or in person around Beckley and Southern West Virginia.',
      button: 'Send message',
      thanks: 'Thanks, your message is on its way. I’ll get back to you soon.',
    },
  },
  offers: [
    {
      slug: 'consult',
      title: 'Consultation call',
      priceCents: 15000,
      unit: '1 hour, by video or phone',
      summary: 'Talk through a technical question, a quote you’ve been sent, or an idea you want to build. You leave knowing your options.',
      includes: ['One hour, one-to-one', 'A short written summary and next steps afterwards', 'Plain English, no jargon'],
      needsBooking: true,
      button: 'Book a consultation',
    },
    {
      slug: 'health-check',
      title: 'Website health check',
      priceCents: 35000,
      unit: 'Written report within 5 business days',
      summary: 'A careful look at your website’s speed, plugins, security and search basics, with a prioritized list of what to fix.',
      includes: ['Page speed and Core Web Vitals review', 'Plugin, theme and update audit', 'Security and backup basics', 'A 30-minute call to walk through the report'],
      needsBooking: true,
      button: 'Order a health check',
    },
    {
      slug: 'scope',
      title: 'Project scope & estimate',
      priceCents: 75000,
      unit: 'Written plan within 2 weeks',
      summary: 'Turn an idea for software or an app into a clear plan: what a first version needs, roughly what it costs, and what can wait.',
      includes: ['Kick-off call to understand the goal', 'Feature list for a first version', 'Cost and time ranges you can take to any developer', 'Options to build, buy or wait'],
      needsBooking: true,
      button: 'Start a project scope',
    },
  ],
  offersPage: {
    heading: 'Services & pricing',
    intro: 'Clear, fixed prices for the most common ways I help. Pay securely online, then pick a time that suits you. Bigger or ongoing work is quoted after a conversation.',
    footnote: 'Not sure which fits? Send me a message and I’ll point you the right way, free.',
  },
  booking: {
    // Paste your Cal.com or Calendly link here, e.g. 'https://cal.com/patrickgodbey/consult'.
    url: '',
    label: 'Pick a time',
  },
  legal: {
    updated: '2026-12-01',
    privacy: {
      intro: `This explains what information Patrick Godbey collects through this website and client portal, why, and what you can ask me to do with it. In short: I collect only what I need to work with you and get paid, I don’t sell it, and I don’t use advertising trackers.`,
      sections: [
        {
          heading: 'What I collect',
          paragraphs: [
            'Contact form: your name, email address and message.',
            'Purchases: your name, email address and what you bought. Card details are entered on Stripe’s secure payment page and never reach this site.',
            'Client portal: your name, company, email address, an optional photo, and the projects, comments and invoices we share. For security, sign-ins and account changes are logged with the date and IP address.',
            'Site visits: anonymous visit counts (pages viewed, country, device type) without cookies or personal identifiers.',
          ],
        },
        {
          heading: 'How I use it',
          paragraphs: [
            'To reply to you, deliver the work you asked for, send invoices and receipts, and keep the portal secure. I don’t send marketing email unless you ask for it, and I never sell or rent your information.',
          ],
        },
        {
          heading: 'Services that help run this site',
          paragraphs: [
            'Cloudflare hosts the site and its database. Stripe processes payments. Resend delivers email. Each only receives what it needs to do that job and is bound by its own privacy and security commitments.',
          ],
        },
        {
          heading: 'Cookies',
          paragraphs: [
            'The site uses a sign-in cookie for the client portal and a cookie that remembers your light or dark theme choice. There are no advertising or tracking cookies.',
          ],
        },
        {
          heading: 'How long I keep it',
          paragraphs: [
            'Contact messages are kept while they’re useful for our conversation. Invoices and payment records are kept as long as tax law requires (usually seven years). You can ask me to delete anything else at any time.',
          ],
        },
        {
          heading: 'Your choices',
          paragraphs: [
            `You can ask to see, correct or delete your information by emailing ${contactEmail}. I’ll reply within 30 days.`,
          ],
        },
      ],
    },
    terms: {
      intro: 'These terms cover buying a fixed-price service on this website and using the client portal. Larger projects may also have their own written agreement, which takes priority where the two differ.',
      sections: [
        {
          heading: 'Services and payment',
          paragraphs: [
            'Prices are in US dollars and listed on the Services & pricing page. Fixed-price services are paid in full upfront through Stripe. Other work is billed by invoice, payable within the terms shown on the invoice.',
          ],
        },
        {
          heading: 'Scheduling',
          paragraphs: [
            'After paying for a call or review, you’ll pick a time using the booking link or I’ll email you within one business day to schedule. Please give at least 24 hours’ notice to reschedule.',
          ],
        },
        {
          heading: 'Refunds',
          paragraphs: [
            'If you change your mind before we’ve met or before work has started, you get a full refund. Missed appointments without 24 hours’ notice aren’t refunded, but can be rescheduled once. If you’re unhappy with a finished service, tell me within 14 days and we’ll make it right or agree a partial refund. Refunds go back to the original payment method.',
          ],
        },
        {
          heading: 'Advice and responsibility',
          paragraphs: [
            'I give my honest professional opinion based on the information available. Decisions about your business remain yours. To the extent the law allows, my total liability for any service is limited to the amount you paid for it.',
          ],
        },
        {
          heading: 'Client portal',
          paragraphs: [
            'Portal accounts are created by me for clients. Keep your password private and tell me if you think someone else has used your account. I may suspend access that’s misused.',
          ],
        },
        {
          heading: 'Governing law',
          paragraphs: ['These terms are governed by the laws of the State of West Virginia.'],
        },
        {
          heading: 'Contact',
          paragraphs: [`Questions about these terms? Email ${contactEmail}.`],
        },
      ],
    },
  },
  analytics: {
    cloudflareToken: '',
  },
  assistant: {
    model: 'claude-opus-5-5',
    effort: 'medium',
    monthlyBudgetUsd: 20,
    maxChangesPerPlan: 25,
    maxDeletesPerPlan: 5,
  },
};
