/**
 * "Start fresh": removes every client and everything that belongs to them
 * (projects, tasks, comments, time, invoices, milestones, notes, photos), the
 * leads (contact messages and Services page purchases), plus
 * the activity log and the AI assistant's conversations, so a site that was tried out with test data can go live
 * with the first invoice numbered `site.billing.firstInvoiceNumber`.
 * Admin accounts, their sign-ins and their photos are kept.
 */
import { and, count, eq, like, ne, notInArray, or } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { ROLES } from './auth';

/** The phrase the admin types to confirm. */
export const RESET_PHRASE = 'START FRESH';

export interface ResetPreview {
  clients: number;
  projects: number;
  tasks: number;
  invoices: number;
  /** Invoices paid through a live (not test-mode) Stripe checkout. */
  livePayments: number;
  milestones: number;
  notes: number;
  /** Contact form messages and Services page purchases. */
  leads: number;
  activity: number;
}

export async function resetPreview(): Promise<ResetPreview> {
  const db = getDb();
  const n = (q: Promise<{ n: number } | undefined>) => q.then((r) => r?.n ?? 0);
  const [clients, projects, tasks, invoices, livePayments, milestones, notes, messages, purchases, activity] = await Promise.all([
    n(db.select({ n: count() }).from(schema.user).where(ne(schema.user.role, ROLES.admin)).get()),
    n(db.select({ n: count() }).from(schema.project).get()),
    n(db.select({ n: count() }).from(schema.task).get()),
    n(db.select({ n: count() }).from(schema.invoice).get()),
    n(
      db
        .select({ n: count() })
        .from(schema.invoice)
        .where(and(eq(schema.invoice.status, 'paid'), like(schema.invoice.stripeCheckoutSessionId, 'cs_live_%')))
        .get(),
    ),
    n(db.select({ n: count() }).from(schema.milestone).get()),
    n(db.select({ n: count() }).from(schema.clientNote).get()),
    n(db.select({ n: count() }).from(schema.lead).get()),
    n(db.select({ n: count() }).from(schema.purchase).get()),
    n(db.select({ n: count() }).from(schema.activityLog).get()),
  ]);
  return { clients, projects, tasks, invoices, livePayments, milestones, notes, leads: messages + purchases, activity };
}

/** Deletes all client data in one batch (all or nothing). */
export async function startFresh(): Promise<void> {
  const db = getDb();
  const admins = (await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.role, ROLES.admin)).all()).map((a) => a.id);
  const keep = admins.length ? admins : [''];
  // Order matters: children before the rows their foreign keys point at.
  await db.batch([
    // AI assistant chats and plans mention client data, so they go too.
    db.delete(schema.aiPlan),
    db.delete(schema.aiMessage),
    db.delete(schema.aiConversation),
    db.delete(schema.workEntry),
    db.delete(schema.invoiceLine),
    db.delete(schema.invoice),
    db.delete(schema.milestone),
    db.delete(schema.taskComment),
    db.delete(schema.task),
    db.delete(schema.project),
    db.delete(schema.clientNote),
    db.delete(schema.lead),
    db.delete(schema.purchase),
    db.delete(schema.rateLimit),
    db.delete(schema.media).where(or(ne(schema.media.ownerType, 'user'), notInArray(schema.media.ownerId, keep))),
    db.delete(schema.session).where(notInArray(schema.session.userId, keep)),
    db.delete(schema.account).where(notInArray(schema.account.userId, keep)),
    db.delete(schema.verification),
    db.delete(schema.user).where(notInArray(schema.user.id, keep)),
    db.delete(schema.activityLog),
  ]);
}

