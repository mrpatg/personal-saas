/**
 * Milestones (dated goals on a project or task) and the admin calendar,
 * which also shows project due dates and when sent invoices fall due.
 *
 * All milestone changes go through handleMilestoneForm(), which the
 * /admin/milestones endpoint calls for forms on the project, task and
 * calendar pages.
 */
import { and, asc, eq, gte, inArray, lte, ne } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { field } from './auth-helpers';
import { logActivity, type Actor } from './activity';
import { formatDate, parseDate } from './projects';
import { addDays, invoiceNumber, todayISO } from './invoices';
import { formatMoney } from './work';

export type Milestone = typeof schema.milestone.$inferSelect;

/* ---------- Queries ---------- */

/** Milestones of a project (or one task), soonest first, with the task title. */
export function milestonesFor(opts: { projectId?: string; taskId?: string; sharedOnly?: boolean }) {
  const m = schema.milestone;
  const conds = [
    opts.projectId ? eq(m.projectId, opts.projectId) : undefined,
    opts.taskId ? eq(m.taskId, opts.taskId) : undefined,
    opts.sharedOnly ? eq(m.sharedWithClient, true) : undefined,
  ];
  return getDb()
    .select({ milestone: m, taskTitle: schema.task.title })
    .from(m)
    .leftJoin(schema.task, eq(m.taskId, schema.task.id))
    .where(and(...conds))
    .orderBy(asc(m.date), asc(m.createdAt))
    .all();
}

/** A milestone that isn't done and whose date has passed. */
export function isOverdue(ms: Pick<Milestone, 'date' | 'completedAt'>, today = todayISO()): boolean {
  return !ms.completedAt && ms.date < today;
}

export type CalendarKind = 'milestone' | 'project' | 'invoice';

export interface CalendarItem {
  date: string;
  kind: CalendarKind;
  title: string;
  /** Project (and client) the item belongs to. */
  context: string;
  href: string;
  done: boolean;
  overdue: boolean;
  /** Milestone id, for the inline "done" toggle. */
  milestoneId?: string;
}

export const calendarKinds: Record<CalendarKind, { label: string; dot: string; chip: string }> = {
  milestone: { label: 'Milestone', dot: 'bg-primary', chip: 'bg-primary-soft text-primary' },
  project: { label: 'Project due', dot: 'bg-amber-500', chip: 'bg-amber-50 text-amber-900' },
  invoice: { label: 'Invoice due', dot: 'bg-rose-500', chip: 'bg-rose-50 text-rose-900' },
};

/** Everything dated between `from` and `to` (inclusive, YYYY-MM-DD), soonest first. */
export async function calendarItems(from: string, to: string): Promise<CalendarItem[]> {
  const db = getDb();
  const today = todayISO();
  const m = schema.milestone;
  const p = schema.project;
  const [milestones, projects, invoices] = await Promise.all([
    db
      .select({ milestone: m, projectName: p.name, clientName: schema.user.name, taskTitle: schema.task.title })
      .from(m)
      .innerJoin(p, eq(m.projectId, p.id))
      .innerJoin(schema.user, eq(p.clientId, schema.user.id))
      .leftJoin(schema.task, eq(m.taskId, schema.task.id))
      .where(and(gte(m.date, from), lte(m.date, to)))
      .all(),
    db
      .select({ project: p, clientName: schema.user.name })
      .from(p)
      .innerJoin(schema.user, eq(p.clientId, schema.user.id))
      .where(and(gte(p.dueDate, from), lte(p.dueDate, to), ne(p.status, 'archived')))
      .all(),
    db
      .select({ invoice: schema.invoice, clientName: schema.user.name })
      .from(schema.invoice)
      .innerJoin(schema.user, eq(schema.invoice.clientId, schema.user.id))
      .where(and(gte(schema.invoice.dueDate, from), lte(schema.invoice.dueDate, to), inArray(schema.invoice.status, ['sent', 'paid'])))
      .all(),
  ]);

  const items: CalendarItem[] = [
    ...milestones.map(({ milestone: ms, projectName, clientName, taskTitle }) => ({
      date: ms.date,
      kind: 'milestone' as const,
      title: ms.title,
      context: [projectName, taskTitle, clientName].filter(Boolean).join(' · '),
      href: ms.taskId ? `/admin/tasks/${ms.taskId}#milestones` : `/admin/projects/${ms.projectId}#milestones`,
      done: Boolean(ms.completedAt),
      overdue: isOverdue(ms, today),
      milestoneId: ms.id,
    })),
    ...projects.map(({ project: pr, clientName }) => ({
      date: pr.dueDate!,
      kind: 'project' as const,
      title: `${pr.name} due`,
      context: clientName,
      href: `/admin/projects/${pr.id}`,
      done: pr.status === 'completed',
      overdue: pr.status !== 'completed' && pr.dueDate! < today,
    })),
    ...invoices.map(({ invoice: inv, clientName }) => ({
      date: inv.dueDate,
      kind: 'invoice' as const,
      title: `${invoiceNumber(inv)} due (${formatMoney(inv.totalCents)})`,
      context: clientName,
      href: `/admin/invoices/${inv.id}`,
      done: inv.status === 'paid',
      overdue: inv.status === 'sent' && inv.dueDate < today,
    })),
  ];
  const order: Record<CalendarKind, number> = { milestone: 0, project: 1, invoice: 2 };
  return items.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind] || a.title.localeCompare(b.title));
}

/** Open items before today (milestones, unfinished projects, unpaid invoices), oldest first. */
export async function overdueItems(): Promise<CalendarItem[]> {
  const items = await calendarItems('0000-01-01', addDays(todayISO(), -1));
  return items.filter((i) => i.overdue);
}

/** Overdue items, then what's coming up in the next `days` days (not done). */
export async function upcomingItems(days = 30, limit = 8): Promise<CalendarItem[]> {
  const today = todayISO();
  const [late, soon] = await Promise.all([overdueItems(), calendarItems(today, addDays(today, days))]);
  return [...late, ...soon.filter((i) => !i.done)].slice(0, limit);
}

/* ---------- Month grid ---------- */

/** "2026-12" for a YYYY-MM-DD date. */
export const monthOf = (date: string) => date.slice(0, 7);

/** Parses ?month=YYYY-MM, falling back to this month. */
export function parseMonth(value: string | null): string {
  return value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : monthOf(todayISO());
}

/** The month before or after "YYYY-MM". */
export function shiftMonth(month: string, by: number): string {
  const [y, mo] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}

/** Weeks (Monday first) covering the month, as YYYY-MM-DD dates. */
export function monthWeeks(month: string): string[][] {
  const first = `${month}-01`;
  const weekday = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  let day = addDays(first, -weekday);
  const next = `${shiftMonth(month, 1)}-01`;
  const weeks: string[][] = [];
  while (day < next) {
    const week: string[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(day);
      day = addDays(day, 1);
    }
    weeks.push(week);
  }
  return weeks;
}

/* ---------- Changes ---------- */

export type MilestoneResult = { ok: true; message: string; milestone: Milestone } | { ok: false; error: string };

/**
 * Handles one milestone form: intent "add-milestone", "update-milestone",
 * "toggle-milestone" or "delete-milestone". Adding needs `target`, either
 * "project:<id>" or "task:<id>".
 */
export async function handleMilestoneForm(form: FormData, admin: Actor & { id: string }, request: Request): Promise<MilestoneResult> {
  const db = getDb();
  const intent = milestoneIntent(form);

  if (intent === 'add-milestone') {
    const [kind, targetId] = field(form, 'target').split(':');
    let projectId = '';
    let taskId: string | null = null;
    if (kind === 'task') {
      const t = await db.select().from(schema.task).where(eq(schema.task.id, targetId ?? '')).get();
      if (!t) return { ok: false, error: 'Choose a project or task for the milestone.' };
      projectId = t.projectId;
      taskId = t.id;
    } else if (kind === 'project') {
      const p = await db.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.id, targetId ?? '')).get();
      if (!p) return { ok: false, error: 'Choose a project or task for the milestone.' };
      projectId = p.id;
    } else return { ok: false, error: 'Choose a project or task for the milestone.' };

    const values = readFields(form);
    if ('error' in values) return { ok: false, error: values.error };
    const ms: Milestone = {
      id: crypto.randomUUID(),
      projectId,
      taskId,
      ...values,
      completedAt: null,
      createdById: admin.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.insert(schema.milestone).values(ms).run();
    await log(admin, ms, 'milestone.created', `Added milestone “${ms.title}” on ${formatDate(ms.date)}`, request);
    return { ok: true, message: `Added “${ms.title}”.`, milestone: ms };
  }

  const ms = await db.select().from(schema.milestone).where(eq(schema.milestone.id, field(form, 'milestoneId'))).get();
  if (!ms) return { ok: false, error: 'That milestone no longer exists.' };

  if (intent === 'toggle-milestone') {
    const completedAt = ms.completedAt ? null : new Date();
    await db.update(schema.milestone).set({ completedAt }).where(eq(schema.milestone.id, ms.id)).run();
    await log(admin, ms, completedAt ? 'milestone.done' : 'milestone.reopened', `${completedAt ? 'Completed' : 'Reopened'} milestone “${ms.title}”`, request);
    return { ok: true, message: completedAt ? `Marked “${ms.title}” done.` : `Reopened “${ms.title}”.`, milestone: { ...ms, completedAt } };
  }
  if (intent === 'update-milestone') {
    const values = readFields(form);
    if ('error' in values) return { ok: false, error: values.error };
    await db.update(schema.milestone).set(values).where(eq(schema.milestone.id, ms.id)).run();
    const changes: string[] = [];
    if (values.title !== ms.title) changes.push(`title “${ms.title}” → “${values.title}”`);
    if (values.date !== ms.date) changes.push(`date ${formatDate(ms.date)} → ${formatDate(values.date)}`);
    if ((values.notes ?? null) !== (ms.notes ?? null)) changes.push('notes');
    if (values.sharedWithClient !== ms.sharedWithClient) changes.push(values.sharedWithClient ? 'now shown to the client' : 'now hidden from the client');
    if (changes.length) await log(admin, ms, 'milestone.updated', `Updated milestone “${values.title}”: ${changes.join('; ')}`, request);
    return { ok: true, message: `Saved “${values.title}”.`, milestone: { ...ms, ...values } };
  }
  if (intent === 'delete-milestone') {
    await db.delete(schema.milestone).where(eq(schema.milestone.id, ms.id)).run();
    await log(admin, ms, 'milestone.deleted', `Deleted milestone “${ms.title}” (${formatDate(ms.date)})`, request);
    return { ok: true, message: `Deleted “${ms.title}”.`, milestone: ms };
  }
  return { ok: false, error: 'Unknown action.' };
}

/** The form's action. The Delete button inside the edit form sends delete=1. */
export function milestoneIntent(form: FormData): string {
  return form.get('delete') === '1' ? 'delete-milestone' : field(form, 'intent');
}

type MilestoneFields = Pick<Milestone, 'title' | 'date' | 'notes' | 'sharedWithClient'>;

function readFields(form: FormData): MilestoneFields | { error: string } {
  const title = field(form, 'title').slice(0, 200);
  const date = parseDate(field(form, 'date'));
  if (!title) return { error: 'Give the milestone a title.' };
  if (!date) return { error: 'Choose a date for the milestone.' };
  return { title, date, notes: field(form, 'notes').slice(0, 2000) || null, sharedWithClient: form.get('shared') === 'on' };
}

async function log(admin: Actor, ms: Milestone, action: string, summary: string, request: Request) {
  const p = await getDb().select({ name: schema.project.name, clientId: schema.project.clientId }).from(schema.project).where(eq(schema.project.id, ms.projectId)).get();
  await logActivity(
    admin,
    {
      action,
      summary: p ? `${summary} (${p.name})` : summary,
      subjectType: ms.taskId ? 'task' : 'project',
      subjectId: ms.taskId ?? ms.projectId,
      clientId: p?.clientId ?? null,
    },
    request,
  );
}

/** Projects and their tasks for the "Attach to" picker on the calendar. */
export async function milestoneTargets() {
  const db = getDb();
  const projects = await db
    .select({ id: schema.project.id, name: schema.project.name, clientName: schema.user.name })
    .from(schema.project)
    .innerJoin(schema.user, eq(schema.project.clientId, schema.user.id))
    .where(ne(schema.project.status, 'archived'))
    .orderBy(asc(schema.project.name))
    .all();
  const tasks = projects.length
    ? await db
        .select({ id: schema.task.id, title: schema.task.title, projectId: schema.task.projectId })
        .from(schema.task)
        .where(and(inArray(schema.task.projectId, projects.map((p) => p.id)), ne(schema.task.status, 'done')))
        .orderBy(asc(schema.task.position))
        .all()
    : [];
  return projects.map((p) => ({ ...p, tasks: tasks.filter((t) => t.projectId === p.id) }));
}

