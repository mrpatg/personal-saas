/**
 * Starts Stripe Checkout for one of site.offers. The Services page (and any
 * landing page) posts a plain form here: <form method="post" action="/buy/consult">.
 * Without Stripe set up, visitors go to the contact form instead.
 */
import type { APIRoute } from 'astro';
import { findOffer, offerCheckoutUrl } from '../../lib/offers';
import { stripeEnabled } from '../../lib/stripe';
import { LIMITS, clientIp, isLimited, recordAttempt } from '../../lib/rate-limit';

export const POST: APIRoute = async ({ params, request, url, redirect }) => {
  const offer = findOffer(params.slug);
  if (!offer) return new Response('Not found', { status: 404 });
  if (!stripeEnabled()) return redirect('/#contact', 303);

  const ip = clientIp(request);
  if (ip) {
    if (await isLimited(`checkout:ip:${ip}`, LIMITS.checkoutPerIp)) return redirect(`/services?error=busy#${offer.slug}`, 303);
    await recordAttempt(`checkout:ip:${ip}`);
  }
  try {
    return redirect(await offerCheckoutUrl(offer, url.origin), 303);
  } catch (err) {
    console.error('Offer checkout failed', err);
    return redirect(`/services?error=checkout#${offer.slug}`, 303);
  }
};

/** A plain link to /buy/<slug> lands on the offer instead. */
export const GET: APIRoute = ({ params, redirect }) => redirect(findOffer(params.slug) ? `/services#${params.slug}` : '/services', 302);
