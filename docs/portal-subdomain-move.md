# Moving the portal to portal.patrickgodbey.com

Goal: the client portal lives at **portal.patrickgodbey.com** again, and
**patrickgodbey.com** (and www) is freed for a separate personal site.

## Where things are today

- One Worker (`personal-saas`) answers on `portal.patrickgodbey.com`,
  `patrickgodbey.com` and `www.patrickgodbey.com` (`AUTH_HOSTS`).
- `PRIMARY_HOST` is `patrickgodbey.com`, so page visits on the portal and www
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
   `www` (the separate app-starter work).
4. **Don't touch mail DNS.** When the apex moves, only its web records change;
   keep MX, SPF/DKIM/DMARC and Resend's records for `portal.` as they are.

## Cutover (about 15 minutes, in this order)

1. **Flip the config** (one small PR to `main`, which deploys it):

   ```jsonc
   "AUTH_HOSTS": "portal.patrickgodbey.com,patrickgodbey.com,www.patrickgodbey.com",
   "PRIMARY_HOST": "portal.patrickgodbey.com",
   "MAIN_SITE_URL": "https://patrickgodbey.com"
   ```

   Then `npm run cf-typegen`. Result: the portal address is the portal's home;
   the apex still shows the marketing pages from this Worker; new emails and
   Stripe links use whichever address the admin is on (use the portal one).
2. **Forward old portal links on the apex.** Cloudflare → patrickgodbey.com
   zone → Rules → Redirect Rules → create a rule (it runs before any Worker,
   so it works no matter what serves the apex):
   - When: custom filter expression
     ```
     (http.host in {"patrickgodbey.com" "www.patrickgodbey.com"}) and
     (starts_with(http.request.uri.path, "/app") or
      starts_with(http.request.uri.path, "/admin") or
      starts_with(http.request.uri.path, "/login") or
      starts_with(http.request.uri.path, "/logout") or
      starts_with(http.request.uri.path, "/setup") or
      starts_with(http.request.uri.path, "/forgot-password") or
      starts_with(http.request.uri.path, "/reset-password") or
      starts_with(http.request.uri.path, "/media/") or
      starts_with(http.request.uri.path, "/thanks") or
      starts_with(http.request.uri.path, "/api/"))
     ```
   - Then: Dynamic redirect, expression
     `concat("https://portal.patrickgodbey.com", http.request.uri.path)`,
     status **308** (keeps form posts working), preserve query string on.

   This keeps every invoice link, password/invite link and open Stripe
   checkout already sent on the apex working.
3. **Hand the apex to the new site.** Remove `patrickgodbey.com` and
   `www.patrickgodbey.com` from this Worker's Domains & Routes and attach
   them to the new site. From here the apex is the personal site.
4. **Check:** `https://portal.patrickgodbey.com/health` shows the latest
   `main` commit; the Status page (on the portal address) is green for
   Domains, Sign-in and Stripe webhook; an old link like
   `https://patrickgodbey.com/app` lands on the portal sign-in;
   `https://portal.patrickgodbey.com/services` lands on the new site.
5. **Later (a few weeks):** remove the apex and www from `AUTH_HOSTS`.

## Things to know

- **Everyone signs in once more.** Sign-in cookies belong to one address, so
  people signed in on the apex are asked to sign in again on the portal.
- **Paid services.** `/services` and `/buy/<slug>` forward to the new site.
  If you still want to sell the fixed-price offers, the new site should link
  its buttons to the portal checkout or carry its own; until then, set
  `MAIN_SITE_URL` back to empty to keep them in the portal (see below).
- **Undo.** Set `PRIMARY_HOST` back to `patrickgodbey.com` and
  `MAIN_SITE_URL` to empty, re-attach the apex to this Worker and delete the
  Redirect Rule.
- **Search engines.** The new site should keep the URLs `/`, `/work/<slug>`
  and `/services` (or redirect them), since search engines have those indexed.
