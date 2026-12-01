/**
 * The public contact form on the home page. Messages are emailed to
 * `site.email.adminNotify` (reply-to set to the visitor), saved in the `lead`
 * table (the admin's Leads page) and recorded in the activity log, so nothing
 * is lost if an email goes astray.
 */
import { and, eq, gte, count } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { site } from '../config/site';
import { renderEmail, sendEmail } from './email';
import { logActivity } from './activity';

export const CONTACT_LIMITS = { name: 120, email: 254, message: 5000 };
/** At most this many messages per visitor IP address per hour. */
const PER_HOUR = 5;

export interface ContactValues {
  name: string;
  email: string;
  message: string;
}

export type ContactResult = { ok: true } | { ok: false; error: string; values: ContactValues };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates, rate-limits, emails and logs one contact form submission. */
export async function handleContactForm(form: FormData, request: Request): Promise<ContactResult> {
  const values: ContactValues = {
    name: String(form.get('name') ?? '').trim().slice(0, CONTACT_LIMITS.name),
    email: String(form.get('email') ?? '').trim().slice(0, CONTACT_LIMITS.email),
    message: String(form.get('message') ?? '').trim().slice(0, CONTACT_LIMITS.message),
  };
  // Hidden field people never see; bots tend to fill it in. Pretend it worked.
  if (String(form.get('website') ?? '').trim()) return { ok: true };

  if (!values.name) return { ok: false, error: 'Please add your name.', values };
  if (!EMAIL_RE.test(values.email)) return { ok: false, error: 'Please check your email address.', values };
  if (values.message.length < 10) return { ok: false, error: 'Please tell me a little more in your message.', values };

  const ip = request.headers.get('cf-connecting-ip');
  if (ip && (await recentFromIp(ip)) >= PER_HOUR) {
    return { ok: false, error: `You’ve sent several messages already. Please email ${site.contactEmail} directly.`, values };
  }

  // Save the lead first, so it's kept even if the email fails.
  try {
    await getDb().insert(schema.lead).values({ id: crypto.randomUUID(), name: values.name, email: values.email, message: values.message, ip }).run();
  } catch (err) {
    console.error('Could not save lead', err);
  }

  const { html, text } = renderEmail({
    preview: `${values.name}: ${values.message.slice(0, 80)}`,
    heading: `New message from ${values.name}`,
    paragraphs: [`${values.name} (${values.email}) sent a message from the contact form on your website. Reply to this email to answer them.`],
    quote: { author: values.name, body: values.message },
    button: { label: 'Open leads', url: `${new URL(request.url).origin}/admin/leads` },
  });
  const sent = await sendEmail({
    to: site.email.adminNotify,
    replyTo: values.email,
    subject: `Website message from ${values.name}`,
    html,
    text,
  });

  const excerpt = values.message.length > 300 ? `${values.message.slice(0, 300)}…` : values.message;
  await logActivity({ system: 'Website visitor' }, { action: 'contact.message', summary: `Message from ${values.name} (${values.email}): “${excerpt}”` }, request);
  if (!sent.ok) {
    await logActivity({ system: 'Website visitor' }, { action: 'contact.email_failed', summary: `Couldn’t email the message from ${values.name}: ${sent.error}` }, request);
  }
  return { ok: true };
}

async function recentFromIp(ip: string): Promise<number> {
  const l = schema.activityLog;
  const since = new Date(Date.now() - 60 * 60_000);
  const row = await getDb()
    .select({ n: count() })
    .from(l)
    .where(and(eq(l.action, 'contact.message'), eq(l.ip, ip), gte(l.createdAt, since)))
    .get();
  return row?.n ?? 0;
}
