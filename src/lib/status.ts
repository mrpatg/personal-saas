/**
 * System status checks for /admin/status (and /admin/status.json): is each
 * part of the portal set up and working? Each check returns quickly and never
 * throws; slow outside services time out after a few seconds.
 */
import { env } from 'cloudflare:workers';
import Anthropic from '@anthropic-ai/sdk';
import { and, desc, gte, inArray, sql } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { site } from '../config/site';
import { allowedHosts } from './auth';
import { emailEnabled } from './email';
import { stripeEnabled, stripeTestMode } from './stripe';
import { formatWhen } from './activity';
import { formatUsd, spentThisMonth } from './assistant/run';
import { build, shortCommit } from './build-info';
import journal from '../../migrations/meta/_journal.json';

export type CheckState = 'ok' | 'warn' | 'fail' | 'off';

export interface Check {
  id: string;
  label: string;
  state: CheckState;
  /** One plain sentence on what was found. */
  detail: string;
  /** What to do about it, when something needs doing. */
  fix?: string;
}

/** Applied vs. pending migrations (also used by /health). */
export async function migrationStatus(): Promise<{ pending: string[] }> {
  const db = getDb();
  const hasTable = await db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'`);
  const applied = hasTable.length ? new Set((await db.all<{ name: string }>(sql`SELECT name FROM d1_migrations`)).map((r) => r.name)) : new Set<string>();
  return { pending: journal.entries.map((e) => `${e.tag}.sql`).filter((name) => !applied.has(name)) };
}

async function timed<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms)));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Wraps a check so an unexpected error shows as a failed check instead of breaking the page. */
async function safely(id: string, label: string, run: () => Promise<Omit<Check, 'id' | 'label'>>): Promise<Check> {
  try {
    return { id, label, ...(await run()) };
  } catch (err) {
    return { id, label, state: 'fail', detail: `The check itself failed: ${message(err)}` };
  }
}

function hostAllowed(host: string): boolean {
  return allowedHosts.some((pattern) => {
    const re = new RegExp(`^${pattern.replace(/[.]/g, '\\.').replace(/\*/g, '[^.]*')}$`);
    return re.test(host) || re.test(host.replace(/:\d+$/, ''));
  });
}

/** Runs every check. `origin` is this site's URL, e.g. https://portal.example.com. */
export async function runChecks(origin: string): Promise<Check[]> {
  const db = getDb();
  const url = new URL(origin);

  const checks = await Promise.all([
    safely('version', 'Live version', async () => {
      if (!build.commit) return { state: 'warn', detail: 'This build doesn’t know which commit it came from (it was built outside git).', fix: 'Deploy through Cloudflare Workers Builds from main, or with "npm run deploy" from an up-to-date main.' };
      const when = build.builtAt ? `, built ${formatWhen(new Date(build.builtAt))}` : '';
      const detail = `Commit ${shortCommit} from ${build.branch || 'an unknown branch'}${when}.`;
      if (build.branch && build.branch !== 'main' && build.branch !== 'HEAD') {
        return { state: 'warn', detail: `${detail} The live site should run main.`, fix: 'Redeploy main: merge to main, or in Cloudflare open the Worker’s Deployments and deploy the latest main build.' };
      }
      return { state: 'ok', detail: `${detail} Compare it with the latest commit on main.` };
    }),

    safely('domains', 'Domains', async () => {
      const primary = String(env.PRIMARY_HOST ?? '').trim();
      const main = String(env.MAIN_SITE_URL ?? '').trim();
      const where = primary ? `Main address: ${primary}; other custom domains redirect there.` : 'No PRIMARY_HOST, so every custom domain serves the site as it is.';
      const pages = main ? ` Portal only: the home page, case studies and services are at ${main}.` : ' The home page, case studies and services are served here.';
      if (primary && url.hostname !== primary && !url.hostname.endsWith('.workers.dev') && url.hostname !== 'localhost')
        return { state: 'warn', detail: `${where}${pages} You're viewing this on ${url.hostname}.`, fix: 'Check PRIMARY_HOST in wrangler.jsonc.' };
      return { state: 'ok', detail: `${where}${pages}` };
    }),

    safely('database', 'Database', async () => {
      const row = await db.select({ n: sql<number>`count(*)` }).from(schema.user).get();
      return { state: 'ok', detail: `Connected. ${row?.n ?? 0} user account${row?.n === 1 ? '' : 's'}.` };
    }),

    safely('migrations', 'Database migrations', async () => {
      const { pending } = await migrationStatus();
      return pending.length
        ? { state: 'fail', detail: `${pending.length} not applied: ${pending.join(', ')}.`, fix: 'Check that the Cloudflare deploy command is "npm run deploy:ci", or run "npm run db:migrate:remote".' }
        : { state: 'ok', detail: `All ${journal.entries.length} applied.` };
    }),

    safely('auth', 'Sign-in', async () => {
      const secret = env.BETTER_AUTH_SECRET ?? '';
      if (secret.length < 32) return { state: 'fail', detail: 'BETTER_AUTH_SECRET is missing or too short.', fix: 'Run: npx wrangler secret put BETTER_AUTH_SECRET (use openssl rand -base64 32).' };
      if (!hostAllowed(url.host)) return { state: 'fail', detail: `${url.host} isn't in AUTH_HOSTS, so sign-in fails on this address.`, fix: 'Add it to AUTH_HOSTS in wrangler.jsonc.' };
      return { state: 'ok', detail: `Secret set, and ${url.hostname} is an allowed address.` };
    }),

    safely('email', 'Email (Resend)', async () => {
      if (!emailEnabled()) return { state: 'off', detail: 'RESEND_API_KEY isn’t set, so no emails are sent.', fix: 'Run: npx wrangler secret put RESEND_API_KEY' };
      const senderDomain = site.email.from.match(/@([^>\s]+)/)?.[1]?.toLowerCase() ?? '';
      let domainNote = '';
      let state: CheckState = 'ok';
      let fix: string | undefined;
      try {
        const res = await timed(fetch('https://api.resend.com/domains', { headers: { authorization: `Bearer ${env.RESEND_API_KEY}` } }));
        if (res.status === 401 || res.status === 403) domainNote = 'Key works for sending (it can’t list domains, so the domain wasn’t checked).';
        else if (!res.ok) {
          state = 'warn';
          domainNote = `Resend answered ${res.status}.`;
        } else {
          const body = (await res.json()) as { data?: { name: string; status: string }[] };
          const domain = body.data?.find((d) => d.name.toLowerCase() === senderDomain);
          if (!domain) {
            state = 'fail';
            domainNote = `The sender domain ${senderDomain} isn’t in your Resend account, so Resend will refuse to send (403).`;
            fix = `Verify ${senderDomain} in Resend, or change site.email.from to an address on a verified domain.`;
          } else if (domain.status !== 'verified') {
            state = 'warn';
            domainNote = `${senderDomain} is "${domain.status}" in Resend, not verified yet.`;
            fix = 'Finish the DNS records Resend shows for the domain.';
          } else domainNote = `Sending from ${senderDomain}, which is verified.`;
        }
      } catch (err) {
        state = 'warn';
        domainNote = `Couldn’t reach Resend: ${message(err)}.`;
      }
      // The latest email outcome the portal recorded.
      const l = schema.activityLog;
      const last = await db
        .select()
        .from(l)
        .where(inArray(l.action, ['invoice.emailed', 'invoice.email_failed', 'client.invited', 'client.invite_failed']))
        .orderBy(desc(l.createdAt))
        .limit(1)
        .get();
      if (last?.action.endsWith('_failed')) {
        if (state === 'ok') state = 'warn';
        domainNote += ` The last email failed (${formatWhen(last.createdAt)}): ${last.summary}`;
      } else if (last) domainNote += ` Last email sent ${formatWhen(last.createdAt)}.`;
      return { state, detail: domainNote.trim(), fix };
    }),

    safely('stripe', 'Payments (Stripe)', async () => {
      if (!stripeEnabled()) return { state: 'off', detail: 'STRIPE_SECRET_KEY isn’t set, so clients don’t see “Pay now”.', fix: 'Run: npx wrangler secret put STRIPE_SECRET_KEY' };
      const key = env.STRIPE_SECRET_KEY ?? '';
      // Common copy-paste mistakes, spotted without calling Stripe.
      if (/^pk_/.test(key)) return { state: 'fail', detail: 'STRIPE_SECRET_KEY holds the publishable key (pk_…), not the secret key.', fix: 'Copy the Secret key (sk_live_… or sk_test_…) from Stripe → Developers → API keys and run: npx wrangler secret put STRIPE_SECRET_KEY' };
      if (key !== key.trim() || /\s|["']/.test(key)) return { state: 'fail', detail: 'STRIPE_SECRET_KEY contains spaces, line breaks or quotes from pasting.', fix: 'Paste just the key: npx wrangler secret put STRIPE_SECRET_KEY' };
      if (!/^(sk|rk)_(live|test)_/.test(key)) return { state: 'fail', detail: `STRIPE_SECRET_KEY doesn’t look like a Stripe secret key (it starts “${key.slice(0, 5)}…”).`, fix: 'Copy the Secret key from Stripe → Developers → API keys and run: npx wrangler secret put STRIPE_SECRET_KEY' };
      const mode = stripeTestMode() ? 'test mode' : 'live mode';
      const headers = { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
      try {
        const res = await timed(fetch('https://api.stripe.com/v1/balance', { headers }));
        if (!res.ok) {
          const reason = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message;
          if (res.status === 403 && key.startsWith('rk_')) return { state: 'warn', detail: `This is a restricted key (${mode}) that can’t read the balance, so it couldn’t be fully checked.`, fix: 'Use the standard Secret key (sk_…), or give the restricted key write access to Checkout Sessions and read access to Balance and Webhook Endpoints.' };
          return { state: 'fail', detail: `Stripe rejected the secret key (${res.status})${reason ? `: ${reason}` : '.'}`, fix: 'Copy the Secret key from Stripe → Developers → API keys (same account and mode as the webhook) and run: npx wrangler secret put STRIPE_SECRET_KEY' };
        }
      } catch (err) {
        return { state: 'warn', detail: `Couldn’t reach Stripe: ${message(err)}.` };
      }
      return { state: stripeTestMode() ? 'warn' : 'ok', detail: `Key works, in ${mode}.${stripeTestMode() ? ' Payments are test payments only.' : ''}`, fix: stripeTestMode() ? 'Switch to live keys when you’re ready to take real payments.' : undefined };
    }),

    safely('webhook', 'Stripe webhook', async () => {
      if (!stripeEnabled()) return { state: 'off', detail: 'Off until Stripe is set up.' };
      const endpoint = `${origin}/api/stripe/webhook`;
      if (!env.STRIPE_WEBHOOK_SECRET) return { state: 'fail', detail: 'STRIPE_WEBHOOK_SECRET isn’t set, so payments won’t mark invoices paid automatically.', fix: 'Run: npx wrangler secret put STRIPE_WEBHOOK_SECRET' };
      const needed = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed'];
      try {
        const res = await timed(fetch('https://api.stripe.com/v1/webhook_endpoints?limit=100', { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }));
        if (!res.ok) return { state: 'warn', detail: `Secret set, but Stripe answered ${res.status} when listing webhooks (a restricted key can’t).` };
        const body = (await res.json()) as { data: { url: string; status: string; enabled_events: string[] }[] };
        const hook = body.data.find((h) => h.url === endpoint);
        if (!hook) return { state: 'fail', detail: `No webhook in this Stripe mode points at ${endpoint}.`, fix: 'In Stripe → Developers → Webhooks, add a destination for that URL with the checkout.session events.' };
        if (hook.status !== 'enabled') return { state: 'fail', detail: 'The webhook is disabled in Stripe.', fix: 'Enable it in Stripe → Developers → Webhooks.' };
        const missing = hook.enabled_events.includes('*') ? [] : needed.filter((e) => !hook.enabled_events.includes(e));
        if (missing.length) return { state: 'warn', detail: `Missing events: ${missing.join(', ')}.`, fix: 'Add them to the webhook in Stripe.' };
      } catch (err) {
        return { state: 'warn', detail: `Secret set; couldn’t reach Stripe to check the webhook: ${message(err)}.` };
      }
      const last = await db.select().from(schema.activityLog).where(inArray(schema.activityLog.action, ['invoice.paid'])).orderBy(desc(schema.activityLog.createdAt)).limit(1).get();
      return { state: 'ok', detail: `Enabled, pointing at this site, with the right events.${last ? ` Last payment recorded ${formatWhen(last.createdAt)}.` : ''}` };
    }),

    safely('offers', 'Services page checkout', async () => {
      if (!site.offers.length) return { state: 'off', detail: 'No offers in site.offers, so /services shows none.' };
      if (!stripeEnabled()) return { state: 'warn', detail: 'Stripe isn’t set up, so Buy buttons send visitors to the contact form.', fix: 'Set STRIPE_SECRET_KEY (see the Stripe check).' };
      const needsBooking = site.offers.some((o) => o.needsBooking);
      if (needsBooking && !site.booking.url.trim())
        return { state: 'warn', detail: `${site.offers.length} offers for sale. No booking link, so buyers are told you’ll email them to schedule.`, fix: 'Paste your Cal.com or Calendly link into site.booking.url.' };
      return { state: 'ok', detail: `${site.offers.length} offers for sale${needsBooking ? ', with a booking link after payment' : ''}.` };
    }),

    safely('assistant', 'AI assistant (Claude)', async () => {
      const key = env.ANTHROPIC_API_KEY ?? '';
      if (!key) return { state: 'off', detail: 'ANTHROPIC_API_KEY isn’t set, so the assistant is off.', fix: 'Create a key at platform.claude.com, then run: npx wrangler secret put ANTHROPIC_API_KEY' };
      if (key !== key.trim() || /\s|["']/.test(key)) return { state: 'fail', detail: 'ANTHROPIC_API_KEY contains spaces, line breaks or quotes from pasting.', fix: 'Paste just the key: npx wrangler secret put ANTHROPIC_API_KEY' };
      const spent = await spentThisMonth();
      const budget = site.assistant.monthlyBudgetUsd * 1_000_000;
      const usage = `${formatUsd(spent)} of the ${formatUsd(budget)} monthly budget used.`;
      try {
        // Looking up the model is free, and proves the key works and the model name is right.
        await new Anthropic({ apiKey: key, baseURL: env.ANTHROPIC_BASE_URL || undefined, timeout: 8000, maxRetries: 0 }).models.retrieve(site.assistant.model);
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError) return { state: 'fail', detail: 'Anthropic rejected the API key.', fix: 'Create a new key and run: npx wrangler secret put ANTHROPIC_API_KEY' };
        if (err instanceof Anthropic.NotFoundError) return { state: 'fail', detail: `The model “${site.assistant.model}” wasn’t found.`, fix: 'Fix site.assistant.model in src/config/site.ts.' };
        if (err instanceof Anthropic.APIError && err.status) return { state: 'warn', detail: `Anthropic answered ${err.status}. ${usage}` };
        return { state: 'warn', detail: `Couldn’t reach Anthropic: ${message(err)}. ${usage}` };
      }
      return { state: spent >= budget ? 'warn' : 'ok', detail: `Key works with ${site.assistant.model}. ${usage}`, fix: spent >= budget ? 'Raise site.assistant.monthlyBudgetUsd to keep using it this month.' : undefined };
    }),

    safely('problems', 'Problems in the last 7 days', async () => {
      const since = new Date(Date.now() - 7 * 86_400_000);
      const l = schema.activityLog;
      const rows = await db
        .select({ action: l.action, n: sql<number>`count(*)` })
        .from(l)
        .where(and(gte(l.createdAt, since), inArray(l.action, ['invoice.email_failed', 'client.invite_failed', 'contact.email_failed', 'invoice.payment_failed', 'invoice.paid_while_void', 'invoice.checkout_failed', 'user.sign_in_failed'])))
        .groupBy(l.action)
        .all();
      const count = (a: string) => rows.find((r) => r.action === a)?.n ?? 0;
      const emails = count('invoice.email_failed') + count('client.invite_failed') + count('contact.email_failed');
      const payments = count('invoice.payment_failed') + count('invoice.paid_while_void') + count('invoice.checkout_failed');
      const signins = count('user.sign_in_failed');
      const parts = [
        emails && `${emails} failed email${emails === 1 ? '' : 's'}`,
        payments && `${payments} payment problem${payments === 1 ? '' : 's'}`,
        signins && `${signins} failed sign-in${signins === 1 ? '' : 's'}`,
      ].filter(Boolean);
      if (!parts.length) return { state: 'ok', detail: 'None recorded.' };
      return { state: emails || payments ? 'warn' : 'ok', detail: `${parts.join(', ')}. See the Activity page for details.` };
    }),
  ]);
  return checks;
}

/** The worst state across checks ("off" counts as fine). */
export function overall(checks: Check[]): CheckState {
  if (checks.some((c) => c.state === 'fail')) return 'fail';
  if (checks.some((c) => c.state === 'warn')) return 'warn';
  return 'ok';
}
