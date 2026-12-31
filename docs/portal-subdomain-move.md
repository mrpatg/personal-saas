# Moving the portal to portal.patrickgodbey.com

Goal: the client portal lives at **portal.patrickgodbey.com** again, and
**patrickgodbey.com** (and www) is freed for a separate personal site.

## Where things are today

- One Worker (`personal-saas`) answers on `portal.patrickgodbey.com`,
  `patrickgodbey.com` and `www.patrickgodbey.com` (`AUTH_HOSTS`).
- Before step 1 of the cutover, `PRIMARY_HOST` is `patrickgodbey.com`, so page visits on the portal and www
  addresses get a 301 to the apex (`src/lib/canonical.ts`).
- The apex serves both the marketing pages (home, `/work`, `/services`,
  `/buy`, `/privacy`, `/terms`) and the portal (`/login`, `/app`, `/admin`).
- Links in emails and Stripe return URLs use the address the request came in
  on, so everything sent recently points at `patrickgodbey.com/...`.
- Email already sends from `patrick@portal.patrickgodbey.com` (verified in
  Resend). Nothing about email changes.

## What's staged in code (does nothing until switched on)

`MAIN_SITE_URL` in `wrangler.jsonc` (empty today). When set, e.g. to
`https://patrickgodbey.com`, the app runs in **portal-only mode**
(`src/lib/main-site.ts`):

- `/` goes to sign-in, or straight to `/admin` / `/app` when signed in.
- `/work`, `/services` and `/buy` forward to the same path on the main site
  (301 for visits, 303 for form posts).
- Public links (header nav, "Services & pricing", "Back to the home page")
  point at the main site. `/privacy`, `/terms` and `/thanks` stay in the
  portal, and the portal's sitemap lists only those.
- Requests that arrive on the main site's own host are left alone and are
  never sent to `PRIMARY_HOST`, so while the apex still points at this Worker
  it keeps serving the marketing pages as today. No redirect loop, no gap.
- The Status page has a new **Domains** line showing the main address and
  whether portal-only mode is on.

## Before the cutover (safe any time; nothing visible changes)

1. **Stripe webhook.** In Stripe → Developers → Webhooks, edit the existing
   destination's URL to `https://portal.patrickgodbey.com/api/stripe/webhook`.
   Editing keeps the same signing secret, and the portal address already
   reaches this Worker (posts are never redirected), so payments keep working.
   Do this in both test and live mode if both are set up. After cutover the
   Status page, opened on the portal address, checks this URL.
2. **Domains on the Worker.** In Cloudflare → Workers & Pages →
   personal-saas → Settings → Domains & Routes, confirm
   `portal.patrickgodbey.com` is attached as a Custom Domain.
3. **New personal site** is built and ready to take `patrickgodbey.com` and
   `www` (the `pgcom` repo).
4. **Don't touch mail DNS.** When the apex moves, only its web records change;
   keep MX, SPF/DKIM/DMARC and Resend's records for `portal.` as they are.

## Cutover (in this order)

The new site is the `pgcom` repo. It has its own `/api/` and `/media/` paths and
no `/work`, `/services` or `/buy` pages, so those three stay in the portal and
`MAIN_SITE_URL` stays empty.

1. **Stop the redirect** (one small PR to `main`, which deploys it):
   `PRIMARY_HOST` and `MAIN_SITE_URL` both empty. The portal address then works
   by itself and the apex keeps working as before. Don't point `PRIMARY_HOST` at
   the portal: the apex would send 301s, which browsers cache, and that would
   hide the new site from past visitors.
2. **Use the portal address** for admin work from here on, so new emails and
   Stripe links point at it.
3. **Hand the apex to the new site.** Remove `patrickgodbey.com` and
   `www.patrickgodbey.com` from this Worker's Domains & Routes, then deploy
   `pgcom`, which claims both. Leave `portal.patrickgodbey.com` attached here.
   The new site forwards old portal links itself
   (`src/routes/portal-redirects.ts` in `pgcom`), so no Cloudflare Redirect Rule
   is needed. Don't add one for `/api/` or `/media/`: it would break the new site.
4. **Check:** `https://portal.patrickgodbey.com/health` shows the latest `main`
   commit; the Status page (on the portal address) is green for Sign-in and
   Stripe webhook; `https://patrickgodbey.com/app` lands on the portal sign-in.
5. **Later (a few weeks):** remove the apex and www from `AUTH_HOSTS`.

## Things to know

- **Everyone signs in once more.** Sign-in cookies belong to one address, so
  people signed in on the apex are asked to sign in again on the portal.
- **Paid services.** `/services` and `/buy/<slug>` stay in the portal. Turning
  on `MAIN_SITE_URL` while the new site forwards those paths here would make a
  redirect loop.
- **Undo.** Detach the apex from the new site, re-attach it to this Worker and
  set `PRIMARY_HOST` back to `patrickgodbey.com`.
- **Search engines.** The new site should keep the URLs `/`, `/work/<slug>`
  and `/services` (or redirect them), since search engines have those indexed.
