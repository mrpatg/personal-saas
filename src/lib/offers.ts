/**
 * Fixed-price offers (site.offers) that anyone can buy on /services, no
 * account needed.
 *
 * Flow: the visitor presses Buy -> POST /buy/<slug> creates a Stripe Checkout
 * Session with `metadata.offer` -> Stripe hosts the payment page -> the
 * webhook and the /thanks page both call applyOfferSession(), which records
 * one `purchase` row per session (idempotent), logs it and emails the admin
 * and the buyer. The buyer then sees the booking link (site.booking).
 */
import { desc, eq, isNull } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { site, type Offer } from '../config/site';
import { createCheckoutSession, type CheckoutSession } from './stripe';
import { logActivity } from './activity';
import { renderEmail, sendEmail } from './email';
import { formatMoney } from './work';

export type Purchase = typeof schema.purchase.$inferSelect;

export function findOffer(slug: string | undefined | null): Offer | undefined {
  return site.offers.find((o) => o.slug === slug);
}

/** Where buyers go to schedule, or null when no booking link is set. */
export function bookingUrl(): string | null {
  return site.booking.url.trim() || null;
}

/** Starts a Stripe Checkout for one offer and returns the payment page URL. */
export async function offerCheckoutUrl(offer: Offer, origin: string): Promise<string> {
  const session = await createCheckoutSession({
    mode: 'payment',
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: site.currency.toLowerCase(),
          unit_amount: offer.priceCents,
          product_data: { name: offer.title, description: offer.unit || undefined },
        },
      },
    ],
    metadata: { offer: offer.slug },
    payment_intent_data: { description: `${site.owner}: ${offer.title}`, metadata: { offer: offer.slug } },
    // Stripe emails its own receipt when receipts are on in the dashboard; this makes sure we get a name too.
    billing_address_collection: 'auto',
    custom_text: { submit: { message: `By paying you agree to the terms at ${origin}/terms, including the refund policy.` } },
    success_url: `${origin}/thanks?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/services?cancelled=${encodeURIComponent(offer.slug)}#${offer.slug}`,
  });
  if (!session.url) throw new Error('Stripe did not return a payment page.');
  return session.url;
}

export type OfferResult = { purchase: Purchase; newlyPaid: boolean } | null;

/**
 * Records the purchase behind a completed, paid Checkout session. Safe to call
 * repeatedly: the unique session id means only the first call inserts.
 * Returns null when the session isn't a paid offer.
 */
export async function applyOfferSession(session: CheckoutSession): Promise<OfferResult> {
  const slug = session.metadata?.offer;
  if (!slug || session.payment_status !== 'paid') return null;
  const db = getDb();
  const offer = findOffer(slug);
  const inserted = await db
    .insert(schema.purchase)
    .values({
      id: crypto.randomUUID(),
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: session.payment_intent,
      offerSlug: slug,
      offerTitle: offer?.title ?? slug,
      amountCents: session.amount_total ?? offer?.priceCents ?? 0,
      currency: (session.currency ?? site.currency).toUpperCase(),
      customerName: session.customer_details?.name ?? null,
      customerEmail: session.customer_details?.email ?? null,
    })
    .onConflictDoNothing({ target: schema.purchase.stripeCheckoutSessionId })
    .returning()
    .all();
  if (inserted.length === 0) {
    const existing = await db.select().from(schema.purchase).where(eq(schema.purchase.stripeCheckoutSessionId, session.id)).get();
    return existing ? { purchase: existing, newlyPaid: false } : null;
  }
  const p = inserted[0];
  await logActivity({ system: 'Stripe' }, { action: 'purchase.paid', summary: `${p.customerName ?? p.customerEmail ?? 'Someone'} bought ${p.offerTitle} (${formatMoney(p.amountCents)})` });
  return { purchase: p, newlyPaid: true };
}

/** Emails the admin about a new purchase, and the buyer a confirmation with the booking link. Never throws. */
export async function notifyPurchase(p: Purchase, origin: string): Promise<void> {
  try {
    const amount = formatMoney(p.amountCents);
    const who = p.customerName || p.customerEmail || 'Someone';
    const admin = renderEmail({
      preview: `${who} bought ${p.offerTitle} for ${amount}`,
      heading: `New purchase: ${p.offerTitle}`,
      paragraphs: [`${who}${p.customerEmail && p.customerName ? ` (${p.customerEmail})` : ''} paid ${amount} for ${p.offerTitle}.`, 'Reply to this email to get in touch with them.'],
      button: { label: 'Open leads', url: `${origin}/admin/leads` },
    });
    const jobs: Promise<unknown>[] = [
      sendEmail({ to: site.email.adminNotify, replyTo: p.customerEmail ?? undefined, subject: `New purchase: ${p.offerTitle} (${amount})`, html: admin.html, text: admin.text }),
    ];
    if (p.customerEmail) {
      const offer = findOffer(p.offerSlug);
      const booking = offer?.needsBooking ? bookingUrl() : null;
      const buyer = renderEmail({
        preview: `Thanks for your payment of ${amount}`,
        heading: 'Thanks, you’re all set',
        paragraphs: [
          `Hi ${(p.customerName ?? '').split(' ')[0] || 'there'}, thanks for booking ${p.offerTitle} (${amount}).`,
          booking
            ? 'If you haven’t picked a time yet, use the button below.'
            : 'I’ll email you within one business day to set up a time.',
          'Reply to this email with anything I should know beforehand.',
        ],
        button: booking ? { label: site.booking.label, url: booking } : undefined,
        footnote: `Refund policy and terms: ${origin}/terms`,
      });
      jobs.push(sendEmail({ to: p.customerEmail, replyTo: site.email.replyTo, subject: `Your ${p.offerTitle} with ${site.owner}`, html: buyer.html, text: buyer.text }));
    }
    await Promise.all(jobs);
  } catch (err) {
    console.error('notifyPurchase failed', err);
  }
}

/** Newest purchases first. */
export function recentPurchases(limit = 100) {
  return getDb().select().from(schema.purchase).orderBy(desc(schema.purchase.createdAt)).limit(limit).all();
}

/** How many purchases and messages haven't been marked handled yet. */
export async function newLeadCounts(): Promise<{ messages: number; purchases: number }> {
  const db = getDb();
  const [m, p] = await Promise.all([
    db.select({ id: schema.lead.id }).from(schema.lead).where(isNull(schema.lead.handledAt)).all(),
    db.select({ id: schema.purchase.id }).from(schema.purchase).where(isNull(schema.purchase.handledAt)).all(),
  ]);
  return { messages: m.length, purchases: p.length };
}
