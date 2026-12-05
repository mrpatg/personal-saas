/**
 * The tools Claude can call. This list IS the assistant's reach: it can only
 * do what a tool here does, and never runs SQL of its own.
 *
 * - Look-up tools (find_clients, get_project, ...) read and return JSON.
 * - Change tools (create_task, update_invoice_draft, ...) check their input,
 *   then add row operations to the Stage instead of writing. Nothing changes
 *   until the admin applies the plan (src/lib/assistant/plans.ts).
 * - submit_plan closes the plan, comparing what Claude says it will do with
 *   what was actually staged.
 *
 * Tool descriptions are written for the model: they're its only manual, so
 * they say when to use each tool and what the fields mean.
 */
import { and, count, eq, like, or, sql } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import { getDb, schema } from '../../db';
import { site } from '../../config/site';
import { ROLES } from '../auth';
import { generatePassword } from '../auth-helpers';
import { allProjects, nextTaskPosition, parseDate, projectTasks, statusChange, PROJECT_STATUSES, TASK_STATUSES, type Project, type Task } from '../projects';
import { formatMoney, taskComments, taskEntries, timeAmount, MAX_COMMENT_LENGTH, type WorkEntry } from '../work';
import { addDays, billToFor, displayStatus, invoiceLines, invoiceName, lineAmount, linesFromEntries, listInvoices, outstanding, todayISO, unbilledEntries, type Invoice } from '../invoices';
import { calendarItems, milestonesFor, type Milestone } from '../milestones';
import { clientNotes, NOTE_MAX } from '../client-notes';
import { recentActivity, formatWhen } from '../activity';
import { validate, type Schema } from './validate';
import type { Stage } from './stage';
import type { Row } from './rows';

/** A problem Claude can fix: sent back as an error result so it can try again. */
export class ToolError extends Error {}

export interface ToolContext {
  stage: Stage;
  admin: { id: string; name: string };
  conversationId: string;
  /** Set once submit_plan succeeds; no more changes in this reply after that. */
  submitted: { id: string; number: number } | null;
  /** Saves the staged plan; provided by run.ts. */
  savePlan: (summary: string, declared: Counts) => Promise<{ id: string; number: number }>;
}

export interface Counts {
  creates: number;
  updates: number;
  deletes: number;
}

interface ToolDef {
  name: string;
  description: string;
  input_schema: Schema & { type: 'object' };
  /** Change tools stage operations; look-up tools only read. */
  write?: boolean;
  run: (input: any, ctx: ToolContext) => Promise<unknown>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/* ---------- Schema helpers ---------- */

const obj = (properties: Record<string, Schema>, required: string[] = []): Schema & { type: 'object' } => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const id = (what: string): Schema => ({ type: 'string', minLength: 1, maxLength: 64, description: `Id of the ${what}, from a look-up tool.` });
const text = (description: string, maxLength = 500): Schema => ({ type: 'string', minLength: 1, maxLength, description });
const optText = (description: string, maxLength = 5000): Schema => ({ type: ['string', 'null'], maxLength, description: `${description} Null to clear.` });
const date = (description: string, nullable = false): Schema => ({
  type: nullable ? ['string', 'null'] : 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: `${description} As YYYY-MM-DD.${nullable ? ' Null to clear.' : ''}`,
});
const dollars = (description: string, nullable = false): Schema => ({ type: nullable ? ['number', 'null'] : 'number', minimum: 0, maximum: 1_000_000, description: `${description} In ${site.currency}, e.g. 125.50.` });

/* ---------- Helpers ---------- */

const cents = (amount: number) => Math.round(amount * 100);
const show = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
};
const moneyOrNull = (c: number | null | undefined) => (c == null ? null : formatMoney(c));
const quote = (s: string) => `“${s}”`;

function checkDate(value: string | null | undefined, label: string): string | null {
  if (value == null) return null;
  const d = parseDate(value);
  if (!d) throw new ToolError(`${label} must be a real date as YYYY-MM-DD.`);
  return d;
}

/** Fields that actually change, for the plan preview. */
function diff(pairs: [label: string, before: unknown, after: unknown][]) {
  return pairs.filter(([, b, a]) => show(b) !== show(a)).map(([label, b, a]) => ({ label, before: show(b), after: show(a) }));
}

async function need<T>(stage: Stage, table: Parameters<Stage['get']>[0], rowId: string, what: string): Promise<T> {
  const row = await stage.get<T>(table, rowId);
  if (!row) throw new ToolError(`No ${what} with id ${rowId}. Use a look-up tool to find the right id; never guess ids.`);
  return row;
}

async function needClient(stage: Stage, clientId: string) {
  const u = await need<typeof schema.user.$inferSelect>(stage, 'user', clientId, 'client');
  if (u.role !== ROLES.client) throw new ToolError(`${u.name} is an admin, not a client.`);
  return u;
}

async function emailTaken(stage: Stage, email: string, exceptId?: string) {
  const inDb = await getDb().select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email)).get();
  if (inDb && inDb.id !== exceptId) return true;
  return stage.inserted('user').some((u) => u.email === email && u.id !== exceptId);
}

const validEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

function invoiceTotals(lines: { amountCents: number }[], taxRateBps: number) {
  const subtotalCents = lines.reduce((n, l) => n + l.amountCents, 0);
  const taxCents = Math.round((subtotalCents * taxRateBps) / 10000);
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

/** The draft's lines as they'll be after the staged changes. */
async function linesAfter(stage: Stage, invoiceId: string) {
  const existing = stage.isNew('invoice', invoiceId) ? [] : await invoiceLines(invoiceId);
  const staged = stage.inserted('invoice_line').filter((l) => l.invoiceId === invoiceId) as { amountCents: number; position: number }[];
  return [...existing, ...staged];
}

async function needDraft(stage: Stage, invoiceId: string) {
  const inv = await need<Invoice>(stage, 'invoice', invoiceId, 'invoice');
  if (inv.status !== 'draft') throw new ToolError(`${invoiceName(inv)} is ${inv.status}; only drafts can be changed. Sent invoices are locked.`);
  return inv;
}

/* ---------- Look-up tools ---------- */

const lookups: ToolDef[] = [
  {
    name: 'find_clients',
    description: 'Search client accounts by name, email or company. Leave search empty to list all clients. Returns ids needed by other tools.',
    input_schema: obj({ search: { type: ['string', 'null'], maxLength: 100, description: 'Part of a name, email or company. Null lists everyone.' } }),
    async run({ search }) {
      const u = schema.user;
      const term = search ? `%${String(search).toLowerCase()}%` : null;
      const rows = await getDb()
        .select({ id: u.id, name: u.name, email: u.email, company: u.company, disabled: u.banned })
        .from(u)
        .where(and(eq(u.role, ROLES.client), term ? or(like(sql`lower(${u.name})`, term), like(sql`lower(${u.email})`, term), like(sql`lower(coalesce(${u.company}, ''))`, term)) : undefined))
        .orderBy(u.name)
        .limit(50)
        .all();
      return { clients: rows };
    },
  },
  {
    name: 'get_client',
    description: "One client's details, private notes (admin-only), projects and what they owe.",
    input_schema: obj({ clientId: id('client') }, ['clientId']),
    async run({ clientId }, { stage }) {
      const c = await needClient(stage, clientId);
      const [notes, projects, owed] = await Promise.all([clientNotes(clientId), allProjects(clientId), outstanding(clientId)]);
      return {
        client: { id: c.id, name: c.name, email: c.email, company: c.company, disabled: c.banned },
        notes: notes.map((n) => ({ id: n.note.id, body: n.note.body, written: formatWhen(n.note.createdAt) })),
        projects: projects.map((p) => ({ id: p.id, name: p.name, status: p.status })),
        owes: { due: formatMoney(owed.dueCents), overdue: formatMoney(owed.overdueCents), invoices: owed.count },
      };
    },
  },
  {
    name: 'list_projects',
    description: 'List projects (all clients, or one), with status, dates, hourly rate and task counts. Archived projects are left out unless includeArchived is true.',
    input_schema: obj({ clientId: { ...id('client'), type: ['string', 'null'] }, includeArchived: { type: 'boolean' } }),
    async run({ clientId, includeArchived }) {
      const rows = await allProjects(clientId ?? undefined);
      return {
        projects: rows
          .filter((p) => includeArchived || p.status !== 'archived')
          .map((p) => ({
            id: p.id,
            name: p.name,
            client: { id: p.clientId, name: p.clientName, company: p.clientCompany },
            status: p.status,
            startDate: p.startDate,
            dueDate: p.dueDate,
            hourlyRate: moneyOrNull(p.hourlyRateCents),
            tasks: { total: p.counts.total, done: p.counts.done },
          })),
      };
    },
  },
  {
    name: 'get_project',
    description: "A project's details with its tasks (in order), milestones, invoices and unbilled work.",
    input_schema: obj({ projectId: id('project') }, ['projectId']),
    async run({ projectId }, { stage }) {
      const p = await need<Project>(stage, 'project', projectId, 'project');
      const [tasks, milestones, invoices, unbilled] = await Promise.all([projectTasks(projectId), milestonesFor({ projectId }), listInvoices({ projectId }), unbilledEntries(projectId)]);
      return {
        project: { id: p.id, clientId: p.clientId, name: p.name, description: p.description, status: p.status, startDate: p.startDate, dueDate: p.dueDate, hourlyRate: moneyOrNull(p.hourlyRateCents) },
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, notes: t.notes })),
        milestones: milestones.map(({ milestone: m, taskTitle }) => ({ id: m.id, title: m.title, date: m.date, done: Boolean(m.completedAt), sharedWithClient: m.sharedWithClient, task: taskTitle })),
        invoices: invoices.map(({ invoice: i }) => ({ id: i.id, name: invoiceName(i), status: displayStatus(i), total: formatMoney(i.totalCents), dueDate: i.dueDate })),
        unbilledWork: formatMoney(unbilled.reduce((n, r) => n + r.entry.amountCents, 0)),
      };
    },
  },
  {
    name: 'get_task',
    description: 'One task with its comments (written by the admin or the client) and logged time and costs.',
    input_schema: obj({ taskId: id('task') }, ['taskId']),
    async run({ taskId }, { stage }) {
      const t = await need<Task>(stage, 'task', taskId, 'task');
      const [comments, entries] = await Promise.all([taskComments(taskId), taskEntries(taskId)]);
      return {
        task: { id: t.id, projectId: t.projectId, title: t.title, status: t.status, notes: t.notes },
        comments: comments.map((c) => ({ by: `${c.authorName} (${c.authorRole})`, at: formatWhen(c.createdAt), body: c.body })),
        work: entries.map((e) => ({ id: e.id, date: e.workDate, kind: e.kind, hours: e.minutes ? +(e.minutes / 60).toFixed(2) : null, amount: formatMoney(e.amountCents), description: e.description, billable: e.billable, invoiced: Boolean(e.invoiceId) })),
      };
    },
  },
  {
    name: 'list_invoices',
    description: 'List invoices, newest first, optionally by status or client. "overdue" means sent and past its due date.',
    input_schema: obj({
      status: { type: ['string', 'null'], enum: ['draft', 'sent', 'overdue', 'paid', 'void', null], description: 'Filter by status, or null for all.' },
      clientId: { ...id('client'), type: ['string', 'null'] },
    }),
    async run({ status, clientId }) {
      const rows = await listInvoices({ clientId: clientId ?? undefined, statuses: status === 'overdue' ? ['sent'] : status ? [status] : undefined });
      return {
        invoices: rows
          .filter(({ invoice: i }) => status !== 'overdue' || displayStatus(i) === 'overdue')
          .slice(0, 100)
          .map(({ invoice: i, clientName, projectName }) => ({ id: i.id, name: invoiceName(i), client: clientName, project: projectName, status: displayStatus(i), total: formatMoney(i.totalCents), issueDate: i.issueDate, dueDate: i.dueDate, paidDate: i.paidDate })),
      };
    },
  },
  {
    name: 'get_invoice',
    description: 'One invoice with its lines.',
    input_schema: obj({ invoiceId: id('invoice') }, ['invoiceId']),
    async run({ invoiceId }, { stage }) {
      const i = await need<Invoice>(stage, 'invoice', invoiceId, 'invoice');
      const lines = await invoiceLines(invoiceId);
      return {
        invoice: { id: i.id, name: invoiceName(i), clientId: i.clientId, projectId: i.projectId, status: displayStatus(i), title: i.title, issueDate: i.issueDate, dueDate: i.dueDate, notes: i.notes, subtotal: formatMoney(i.subtotalCents), tax: formatMoney(i.taxCents), total: formatMoney(i.totalCents) },
        lines: lines.map((l) => ({ id: l.id, kind: l.kind, description: l.description, details: l.details, quantity: l.quantityHundredths / 100, unitPrice: formatMoney(l.unitCents), amount: formatMoney(l.amountCents) })),
      };
    },
  },
  {
    name: 'calendar',
    description: 'Milestones, project due dates and invoice due dates between two dates (at most 6 months apart).',
    input_schema: obj({ from: date('First day.'), to: date('Last day.') }, ['from', 'to']),
    async run({ from, to }) {
      const a = checkDate(from, 'from')!;
      const b = checkDate(to, 'to')!;
      if (b < a) throw new ToolError('"to" is before "from".');
      if (b > addDays(a, 186)) throw new ToolError('Ask for at most 6 months at a time.');
      const items = await calendarItems(a, b);
      return { items: items.map((i) => ({ date: i.date, kind: i.kind, title: i.title, context: i.context, done: i.done, overdue: i.overdue, milestoneId: i.milestoneId })) };
    },
  },
  {
    name: 'recent_activity',
    description: 'The latest entries of the portal activity log (who did what, newest first).',
    input_schema: obj({ limit: { type: 'integer', minimum: 1, maximum: 50 } }),
    async run({ limit }) {
      const { rows } = await recentActivity({ limit: limit ?? 20 });
      return { activity: rows.map((r) => ({ when: formatWhen(r.createdAt), who: r.actorName, what: r.summary })) };
    },
  },
];

/* ---------- Change tools (staged, applied only after approval) ---------- */

const changes: ToolDef[] = [
  {
    name: 'create_client',
    description:
      'Create a client account. No email is sent: after the plan is applied, the admin can send a sign-in link from the Clients page. Check with find_clients first that they do not already exist.',
    input_schema: obj({ name: text('Full name.', 120), email: text('Email address they sign in with.', 254), company: optText('Company or organization.', 200) }, ['name', 'email']),
    write: true,
    async run({ name, email, company }, { stage }) {
      const addr = String(email).trim().toLowerCase();
      if (!validEmail(addr)) throw new ToolError(`${email} is not a valid email address.`);
      if (await emailTaken(stage, addr)) throw new ToolError(`A user with ${addr} already exists.`);
      const userId = crypto.randomUUID();
      stage.insert('user', { id: userId, name: name.trim(), email: addr, emailVerified: false, role: ROLES.client, company: company?.trim() || null, banned: false });
      // A random password nobody sees; the client sets their own from the emailed link.
      stage.insert('account', { id: crypto.randomUUID(), accountId: userId, providerId: 'credential', userId, password: await hashPassword(generatePassword(4)) });
      stage.add({
        kind: 'create',
        text: `Add client ${name.trim()} (${addr})`,
        fields: diff([['Name', null, name.trim()], ['Email', null, addr], ['Company', null, company]]),
        log: { action: 'client.created', subjectType: 'client', subjectId: userId, clientId: userId },
      });
      return { clientId: userId, note: 'Staged. The id can be used by later changes in this same plan.' };
    },
  },
  {
    name: 'update_client',
    description: "Change a client's name, email or company. Leave a field out to keep it.",
    input_schema: obj({ clientId: id('client'), name: text('New full name.', 120), email: text('New email address.', 254), company: optText('New company.', 200) }, ['clientId']),
    write: true,
    async run({ clientId, name, email, company }, { stage }) {
      const c = await needClient(stage, clientId);
      const set: Row = {};
      if (name !== undefined) set.name = name.trim();
      if (email !== undefined) {
        const addr = email.trim().toLowerCase();
        if (!validEmail(addr)) throw new ToolError(`${email} is not a valid email address.`);
        if (await emailTaken(stage, addr, clientId)) throw new ToolError(`Another user already has ${addr}.`);
        set.email = addr;
      }
      if (company !== undefined) set.company = company?.trim() || null;
      const fields = diff([['Name', c.name, set.name ?? c.name], ['Email', c.email, set.email ?? c.email], ['Company', c.company, 'company' in set ? set.company : c.company]]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('user', clientId, set);
      stage.add({ kind: 'update', text: `Update client ${c.name}`, fields, log: { action: 'client.updated', subjectType: 'client', subjectId: clientId, clientId } });
      return { ok: true };
    },
  },
  {
    name: 'create_project',
    description: 'Create a project for a client.',
    input_schema: obj(
      {
        clientId: id('client'),
        name: text('Project name.', 200),
        description: optText('Short description the client sees.'),
        status: { type: 'string', enum: PROJECT_STATUSES, description: 'Defaults to active.' },
        startDate: date('Start date.', true),
        dueDate: date('Due date.', true),
        hourlyRate: dollars('Default hourly rate for time logged on this project.', true),
      },
      ['clientId', 'name'],
    ),
    write: true,
    async run(input, { stage }) {
      const c = await needClient(stage, input.clientId);
      const row = {
        id: crypto.randomUUID(),
        clientId: c.id,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        status: input.status ?? 'active',
        startDate: checkDate(input.startDate, 'startDate'),
        dueDate: checkDate(input.dueDate, 'dueDate'),
        hourlyRateCents: input.hourlyRate == null ? null : cents(input.hourlyRate),
      };
      stage.insert('project', row);
      stage.add({
        kind: 'create',
        text: `Create project ${quote(row.name)} for ${c.name}`,
        fields: diff([['Status', null, row.status], ['Start', null, row.startDate], ['Due', null, row.dueDate], ['Hourly rate', null, moneyOrNull(row.hourlyRateCents)], ['Description', null, row.description]]),
        log: { action: 'project.created', subjectType: 'project', subjectId: row.id, clientId: c.id },
      });
      return { projectId: row.id, note: 'Staged. The id can be used by later changes in this same plan.' };
    },
  },
  {
    name: 'update_project',
    description: 'Change a project. Leave a field out to keep it. Projects are never deleted; set status to "archived" to hide one from the client.',
    input_schema: obj(
      {
        projectId: id('project'),
        name: text('New name.', 200),
        description: optText('New description.'),
        status: { type: 'string', enum: PROJECT_STATUSES },
        startDate: date('Start date.', true),
        dueDate: date('Due date.', true),
        hourlyRate: dollars('Default hourly rate.', true),
      },
      ['projectId'],
    ),
    write: true,
    async run(input, { stage }) {
      const p = await need<Project>(stage, 'project', input.projectId, 'project');
      const set: Row = {};
      if (input.name !== undefined) set.name = input.name.trim();
      if (input.description !== undefined) set.description = input.description?.trim() || null;
      if (input.status !== undefined) set.status = input.status;
      if (input.startDate !== undefined) set.startDate = checkDate(input.startDate, 'startDate');
      if (input.dueDate !== undefined) set.dueDate = checkDate(input.dueDate, 'dueDate');
      if (input.hourlyRate !== undefined) set.hourlyRateCents = input.hourlyRate == null ? null : cents(input.hourlyRate);
      const after = { ...p, ...set } as Project;
      const fields = diff([
        ['Name', p.name, after.name],
        ['Status', p.status, after.status],
        ['Start', p.startDate, after.startDate],
        ['Due', p.dueDate, after.dueDate],
        ['Hourly rate', moneyOrNull(p.hourlyRateCents), moneyOrNull(after.hourlyRateCents)],
        ['Description', p.description, after.description],
      ]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('project', p.id, set);
      stage.add({ kind: 'update', text: `Update project ${quote(p.name)}`, fields, log: { action: 'project.updated', subjectType: 'project', subjectId: p.id, clientId: p.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'create_task',
    description: 'Add a task to the end of a project. The client can see tasks.',
    input_schema: obj({ projectId: id('project'), title: text('Task title.', 200), notes: optText('Details.'), status: { type: 'string', enum: TASK_STATUSES, description: 'Defaults to todo.' } }, ['projectId', 'title']),
    write: true,
    async run(input, { stage }) {
      const p = await need<Project>(stage, 'project', input.projectId, 'project');
      const base = stage.isNew('project', p.id) ? 0 : await nextTaskPosition(p.id);
      const position = base + stage.inserted('task').filter((t) => t.projectId === p.id).length;
      const status = input.status ?? 'todo';
      const row = { id: crypto.randomUUID(), projectId: p.id, title: input.title.trim(), notes: input.notes?.trim() || null, status, position, completedAt: status === 'done' ? new Date() : null };
      stage.insert('task', row);
      stage.add({
        kind: 'create',
        text: `Add task ${quote(row.title)} to ${quote(p.name)}`,
        fields: diff([['Status', null, status], ['Notes', null, row.notes]]),
        log: { action: 'task.created', subjectType: 'task', subjectId: row.id, clientId: p.clientId },
      });
      return { taskId: row.id, note: 'Staged.' };
    },
  },
  {
    name: 'update_task',
    description: "Change a task's title, notes or status (todo, in_progress, review, done). Leave a field out to keep it.",
    input_schema: obj({ taskId: id('task'), title: text('New title.', 200), notes: optText('New notes.'), status: { type: 'string', enum: TASK_STATUSES } }, ['taskId']),
    write: true,
    async run(input, { stage }) {
      const t = await need<Task>(stage, 'task', input.taskId, 'task');
      const p = await need<Project>(stage, 'project', t.projectId, 'project');
      const set: Row = {};
      if (input.title !== undefined) set.title = input.title.trim();
      if (input.notes !== undefined) set.notes = input.notes?.trim() || null;
      if (input.status !== undefined) Object.assign(set, statusChange(t, input.status));
      const fields = diff([['Title', t.title, set.title ?? t.title], ['Status', t.status, set.status ?? t.status], ['Notes', t.notes, 'notes' in set ? set.notes : t.notes]]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('task', t.id, set);
      stage.add({ kind: 'update', text: `Update task ${quote(t.title)} on ${quote(p.name)}`, fields, log: { action: 'task.updated', subjectType: 'task', subjectId: t.id, clientId: p.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'delete_task',
    description: 'Delete a task and its comments. Tasks with logged time or costs cannot be deleted. Prefer marking tasks done unless the admin clearly asks to delete.',
    input_schema: obj({ taskId: id('task') }, ['taskId']),
    write: true,
    async run({ taskId }, { stage }) {
      if (stage.isNew('task', taskId)) throw new ToolError('That task is being created in this same plan; just leave it out.');
      const t = await need<Task>(stage, 'task', taskId, 'task');
      const p = await need<Project>(stage, 'project', t.projectId, 'project');
      const entries = await getDb().select({ n: count() }).from(schema.workEntry).where(eq(schema.workEntry.taskId, taskId)).get();
      if ((entries?.n ?? 0) > 0) throw new ToolError(`Task ${quote(t.title)} has logged work, so it can't be deleted. Mark it done instead.`);
      // Spell out what the database would do on its own (cascade), so undo can put it all back.
      const comments = await getDb().select({ id: schema.taskComment.id }).from(schema.taskComment).where(eq(schema.taskComment.taskId, taskId)).all();
      for (const c of comments) await stage.remove('task_comment', c.id);
      const milestones = await getDb().select({ id: schema.milestone.id }).from(schema.milestone).where(eq(schema.milestone.taskId, taskId)).all();
      for (const m of milestones) await stage.update('milestone', m.id, { taskId: null });
      await stage.remove('task', taskId);
      stage.add({
        kind: 'delete',
        text: `Delete task ${quote(t.title)} from ${quote(p.name)}${comments.length ? ` and its ${comments.length} comment${comments.length === 1 ? '' : 's'}` : ''}`,
        log: { action: 'task.deleted', subjectType: 'project', subjectId: p.id, clientId: p.clientId },
      });
      return { ok: true };
    },
  },
  {
    name: 'add_task_comment',
    description: 'Post a comment (an update) on a task as the admin. The client sees it on the task page. No email is sent.',
    input_schema: obj({ taskId: id('task'), body: text('The comment.', MAX_COMMENT_LENGTH) }, ['taskId', 'body']),
    write: true,
    async run({ taskId, body }, { stage, admin }) {
      const t = await need<Task>(stage, 'task', taskId, 'task');
      const p = await need<Project>(stage, 'project', t.projectId, 'project');
      const row = { id: crypto.randomUUID(), taskId, authorId: admin.id, body: body.trim() };
      stage.insert('task_comment', row);
      stage.add({ kind: 'create', text: `Comment on ${quote(t.title)}`, fields: [{ label: 'Comment', after: row.body }], log: { action: 'task.commented', subjectType: 'task', subjectId: taskId, clientId: p.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'create_milestone',
    description: 'Add a dated milestone to a project (shown on the calendar), optionally tied to one of its tasks.',
    input_schema: obj(
      {
        projectId: id('project'),
        taskId: { ...id('task'), type: ['string', 'null'] },
        title: text('Milestone title.', 200),
        date: date('Milestone date.'),
        notes: optText('Notes.'),
        sharedWithClient: { type: 'boolean', description: 'Show it to the client. Defaults to true.' },
      },
      ['projectId', 'title', 'date'],
    ),
    write: true,
    async run(input, { stage, admin }) {
      const p = await need<Project>(stage, 'project', input.projectId, 'project');
      if (input.taskId) {
        const t = await need<Task>(stage, 'task', input.taskId, 'task');
        if (t.projectId !== p.id) throw new ToolError('That task belongs to a different project.');
      }
      const row = { id: crypto.randomUUID(), projectId: p.id, taskId: input.taskId ?? null, title: input.title.trim(), date: checkDate(input.date, 'date')!, notes: input.notes?.trim() || null, sharedWithClient: input.sharedWithClient ?? true, createdById: admin.id };
      stage.insert('milestone', row);
      stage.add({
        kind: 'create',
        text: `Add milestone ${quote(row.title)} on ${row.date} to ${quote(p.name)}`,
        fields: diff([['Shared with client', null, row.sharedWithClient ? 'Yes' : 'No'], ['Notes', null, row.notes]]),
        log: { action: 'milestone.created', subjectType: 'project', subjectId: p.id, clientId: p.clientId },
      });
      return { milestoneId: row.id };
    },
  },
  {
    name: 'update_milestone',
    description: 'Change a milestone, or mark it done / not done. Leave a field out to keep it.',
    input_schema: obj(
      { milestoneId: id('milestone'), title: text('New title.', 200), date: date('New date.'), notes: optText('Notes.'), sharedWithClient: { type: 'boolean' }, done: { type: 'boolean' } },
      ['milestoneId'],
    ),
    write: true,
    async run(input, { stage }) {
      const m = await need<Milestone>(stage, 'milestone', input.milestoneId, 'milestone');
      const p = await need<Project>(stage, 'project', m.projectId, 'project');
      const set: Row = {};
      if (input.title !== undefined) set.title = input.title.trim();
      if (input.date !== undefined) set.date = checkDate(input.date, 'date');
      if (input.notes !== undefined) set.notes = input.notes?.trim() || null;
      if (input.sharedWithClient !== undefined) set.sharedWithClient = input.sharedWithClient;
      if (input.done !== undefined && input.done !== Boolean(m.completedAt)) set.completedAt = input.done ? new Date() : null;
      const after = { ...m, ...set } as Milestone;
      const fields = diff([
        ['Title', m.title, after.title],
        ['Date', m.date, after.date],
        ['Done', m.completedAt ? 'Yes' : 'No', after.completedAt ? 'Yes' : 'No'],
        ['Shared with client', m.sharedWithClient ? 'Yes' : 'No', after.sharedWithClient ? 'Yes' : 'No'],
        ['Notes', m.notes, after.notes],
      ]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('milestone', m.id, set);
      stage.add({ kind: 'update', text: `Update milestone ${quote(m.title)} on ${quote(p.name)}`, fields, log: { action: 'milestone.updated', subjectType: 'project', subjectId: p.id, clientId: p.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'delete_milestone',
    description: 'Delete a milestone.',
    input_schema: obj({ milestoneId: id('milestone') }, ['milestoneId']),
    write: true,
    async run({ milestoneId }, { stage }) {
      if (stage.isNew('milestone', milestoneId)) throw new ToolError('That milestone is being created in this same plan; just leave it out.');
      const m = await need<Milestone>(stage, 'milestone', milestoneId, 'milestone');
      const p = await need<Project>(stage, 'project', m.projectId, 'project');
      await stage.remove('milestone', milestoneId);
      stage.add({ kind: 'delete', text: `Delete milestone ${quote(m.title)} (${m.date}) from ${quote(p.name)}`, log: { action: 'milestone.deleted', subjectType: 'project', subjectId: p.id, clientId: p.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'add_client_note',
    description: 'Add a private note about a client. Only admins ever see notes.',
    input_schema: obj({ clientId: id('client'), body: text('The note.', NOTE_MAX) }, ['clientId', 'body']),
    write: true,
    async run({ clientId, body }, { stage, admin }) {
      const c = await needClient(stage, clientId);
      const row = { id: crypto.randomUUID(), clientId, body: body.trim(), authorId: admin.id };
      stage.insert('client_note', row);
      stage.add({ kind: 'create', text: `Add a private note about ${c.name}`, fields: [{ label: 'Note', after: row.body }], log: { action: 'client.note_added', subjectType: 'client', subjectId: clientId, clientId } });
      return { noteId: row.id };
    },
  },
  {
    name: 'update_client_note',
    description: "Replace the text of a client's private note.",
    input_schema: obj({ noteId: id('note'), body: text('The new text.', NOTE_MAX) }, ['noteId', 'body']),
    write: true,
    async run({ noteId, body }, { stage }) {
      const n = await need<typeof schema.clientNote.$inferSelect>(stage, 'client_note', noteId, 'note');
      const c = await needClient(stage, n.clientId);
      const fields = diff([['Note', n.body, body.trim()]]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('client_note', noteId, { body: body.trim() });
      stage.add({ kind: 'update', text: `Edit a private note about ${c.name}`, fields, log: { action: 'client.note_updated', subjectType: 'client', subjectId: c.id, clientId: c.id } });
      return { ok: true };
    },
  },
  {
    name: 'delete_client_note',
    description: "Delete a client's private note.",
    input_schema: obj({ noteId: id('note') }, ['noteId']),
    write: true,
    async run({ noteId }, { stage }) {
      if (stage.isNew('client_note', noteId)) throw new ToolError('That note is being created in this same plan; just leave it out.');
      const n = await need<typeof schema.clientNote.$inferSelect>(stage, 'client_note', noteId, 'note');
      const c = await needClient(stage, n.clientId);
      await stage.remove('client_note', noteId);
      stage.add({ kind: 'delete', text: `Delete a private note about ${c.name}`, fields: [{ label: 'Note', before: n.body.slice(0, 300), after: null }], log: { action: 'client.note_deleted', subjectType: 'client', subjectId: c.id, clientId: c.id } });
      return { ok: true };
    },
  },
  {
    name: 'log_work',
    description:
      'Log billable time or a cost on a task (admin only; clients never see it). Time needs hours and uses hourlyRate, or else the project\'s default rate. An expense needs amount.',
    input_schema: obj(
      {
        taskId: id('task'),
        kind: { type: 'string', enum: ['time', 'expense'] },
        date: date('Day the work was done.'),
        hours: { type: 'number', minimum: 0.01, maximum: 24, description: 'Time entries: hours worked, e.g. 1.5.' },
        hourlyRate: dollars('Time entries: rate to use instead of the project default.'),
        amount: dollars('Expenses: the cost.'),
        description: optText('What was done or bought.', 500),
        billable: { type: 'boolean', description: 'Defaults to true.' },
      },
      ['taskId', 'kind', 'date'],
    ),
    write: true,
    async run(input, { stage, admin }) {
      const t = await need<Task>(stage, 'task', input.taskId, 'task');
      const p = await need<Project>(stage, 'project', t.projectId, 'project');
      const workDate = checkDate(input.date, 'date')!;
      let row: Partial<WorkEntry> & { id: string };
      let label: string;
      if (input.kind === 'time') {
        if (input.hours == null) throw new ToolError('Time entries need hours.');
        const rateCents = input.hourlyRate != null ? cents(input.hourlyRate) : p.hourlyRateCents;
        if (rateCents == null) throw new ToolError(`${quote(p.name)} has no default hourly rate; ask the admin for one and pass hourlyRate.`);
        const minutes = Math.round(input.hours * 60);
        row = { id: crypto.randomUUID(), kind: 'time', minutes, rateCents, amountCents: timeAmount(minutes, rateCents) };
        label = `${+(minutes / 60).toFixed(2)} h at ${formatMoney(rateCents)}/h`;
      } else {
        if (input.amount == null) throw new ToolError('Expenses need an amount.');
        row = { id: crypto.randomUUID(), kind: 'expense', minutes: null, rateCents: null, amountCents: cents(input.amount) };
        label = 'expense';
      }
      Object.assign(row, { taskId: t.id, workDate, description: input.description?.trim() || null, billable: input.billable ?? true, createdById: admin.id });
      stage.insert('work_entry', row);
      stage.add({
        kind: 'create',
        text: `Log ${label} (${formatMoney(row.amountCents!)}) on ${quote(t.title)}`,
        fields: diff([['Date', null, workDate], ['Description', null, row.description], ['Billable', null, row.billable ? 'Yes' : 'No']]),
        log: { action: 'work.logged', subjectType: 'task', subjectId: t.id, clientId: p.clientId },
      });
      return { workEntryId: row.id };
    },
  },
  {
    name: 'create_invoice_draft',
    description:
      'Create a draft invoice. With projectId it pulls in all of that project\'s unbilled billable work (up to workThrough, default today) as lines; without it, give clientId for a blank one-off draft and add lines with add_invoice_line. Drafts are private to the admin; the admin sends them from the Invoices page.',
    input_schema: obj({
      projectId: { ...id('project'), type: ['string', 'null'] },
      clientId: { ...id('client'), type: ['string', 'null'], description: 'Only for drafts without a project.' },
      title: optText('Optional title shown on the invoice.', 200),
      workThrough: date('Only include work done on or before this date.', true),
    }),
    write: true,
    async run(input, { stage }) {
      let client;
      let project: Project | null = null;
      if (input.projectId) {
        project = await need<Project>(stage, 'project', input.projectId, 'project');
        client = await needClient(stage, project.clientId);
      } else if (input.clientId) client = await needClient(stage, input.clientId);
      else throw new ToolError('Give a projectId (to bill its work) or a clientId (for a one-off invoice).');

      const issueDate = todayISO();
      const through = checkDate(input.workThrough, 'workThrough') ?? issueDate;
      const invoiceId = crypto.randomUUID();
      const taxRateBps = Math.round(site.billing.defaultTaxRate * 100);
      // Work entries another change in this plan already claims are skipped.
      const unbilled = project && !stage.isNew('project', project.id) ? await unbilledEntries(project.id, through) : [];
      const free = [];
      for (const r of unbilled) if (!(await stage.get<WorkEntry>('work_entry', r.entry.id))?.invoiceId) free.push(r);
      const lines = linesFromEntries(free);
      stage.insert('invoice', {
        id: invoiceId,
        clientId: client.id,
        projectId: project?.id ?? null,
        status: 'draft',
        title: input.title?.trim() || null,
        billTo: billToFor(client),
        issueDate,
        dueDate: addDays(issueDate, site.billing.paymentTermsDays),
        workThrough: project ? through : null,
        taxRateBps,
        ...invoiceTotals(lines, taxRateBps),
      });
      for (const [i, { entryIds, ...line }] of lines.entries()) {
        stage.insert('invoice_line', { ...line, invoiceId, position: i });
        for (const entryId of entryIds) await stage.update('work_entry', entryId, { invoiceId, invoiceLineId: line.id });
      }
      const total = invoiceTotals(lines, taxRateBps).totalCents;
      stage.add({
        kind: 'create',
        text: `Create a draft invoice for ${client.name}${project ? ` (${quote(project.name)})` : ''}: ${lines.length} line${lines.length === 1 ? '' : 's'}, ${formatMoney(total)}`,
        fields: lines.map((l) => ({ label: l.description, after: formatMoney(l.amountCents) })),
        log: { action: 'invoice.created', subjectType: 'invoice', subjectId: invoiceId, clientId: client.id },
      });
      return { invoiceId, lines: lines.length, total: formatMoney(total) };
    },
  },
  {
    name: 'add_invoice_line',
    description: 'Add a custom line (e.g. a fixed fee or discount) to a draft invoice. quantity × unitPrice = amount.',
    input_schema: obj(
      { invoiceId: id('invoice'), description: text('Line description.', 300), details: optText('Smaller detail text.', 500), quantity: { type: 'number', minimum: 0.01, maximum: 100000 }, unitPrice: dollars('Price per unit.') },
      ['invoiceId', 'description', 'quantity', 'unitPrice'],
    ),
    write: true,
    async run(input, { stage }) {
      const inv = await needDraft(stage, input.invoiceId);
      const existing = await linesAfter(stage, inv.id);
      const quantityHundredths = Math.round(input.quantity * 100);
      const unitCents = cents(input.unitPrice);
      const line = {
        id: crypto.randomUUID(),
        invoiceId: inv.id,
        kind: 'custom',
        taskId: null,
        description: input.description.trim(),
        details: input.details?.trim() || null,
        quantityHundredths,
        unitCents,
        amountCents: lineAmount(quantityHundredths, unitCents),
        position: existing.reduce((m, l) => Math.max(m, l.position), -1) + 1,
      };
      stage.insert('invoice_line', line);
      await stage.update('invoice', inv.id, invoiceTotals([...existing, line], inv.taxRateBps));
      stage.add({
        kind: 'create',
        text: `Add line ${quote(line.description)} (${formatMoney(line.amountCents)}) to ${invoiceName(inv)}`,
        log: { action: 'invoice.line_added', subjectType: 'invoice', subjectId: inv.id, clientId: inv.clientId },
      });
      return { lineId: line.id };
    },
  },
  {
    name: 'update_invoice_draft',
    description: "Change a draft invoice's title, due date or notes. Leave a field out to keep it.",
    input_schema: obj({ invoiceId: id('invoice'), title: optText('Title.', 200), dueDate: date('Due date.'), notes: optText('Notes printed on the invoice.', 2000) }, ['invoiceId']),
    write: true,
    async run(input, { stage }) {
      const inv = await needDraft(stage, input.invoiceId);
      const set: Row = {};
      if (input.title !== undefined) set.title = input.title?.trim() || null;
      if (input.dueDate !== undefined) set.dueDate = checkDate(input.dueDate, 'dueDate');
      if (input.notes !== undefined) set.notes = input.notes?.trim() || null;
      const after = { ...inv, ...set } as Invoice;
      const fields = diff([['Title', inv.title, after.title], ['Due', inv.dueDate, after.dueDate], ['Notes', inv.notes, after.notes]]);
      if (!fields.length) throw new ToolError('Nothing would change.');
      await stage.update('invoice', inv.id, set);
      stage.add({ kind: 'update', text: `Update ${invoiceName(inv)}`, fields, log: { action: 'invoice.updated', subjectType: 'invoice', subjectId: inv.id, clientId: inv.clientId } });
      return { ok: true };
    },
  },
  {
    name: 'delete_invoice_draft',
    description: 'Delete a draft invoice. Its work becomes unbilled again. Sent invoices cannot be deleted.',
    input_schema: obj({ invoiceId: id('invoice') }, ['invoiceId']),
    write: true,
    async run({ invoiceId }, { stage }) {
      if (stage.isNew('invoice', invoiceId)) throw new ToolError('That draft is being created in this same plan; just leave it out.');
      const inv = await needDraft(stage, invoiceId);
      const db = getDb();
      const entries = await db.select({ id: schema.workEntry.id }).from(schema.workEntry).where(eq(schema.workEntry.invoiceId, invoiceId)).all();
      for (const e of entries) await stage.update('work_entry', e.id, { invoiceId: null, invoiceLineId: null });
      const lines = await invoiceLines(invoiceId);
      for (const l of lines) await stage.remove('invoice_line', l.id);
      await stage.remove('invoice', invoiceId);
      stage.add({ kind: 'delete', text: `Delete ${invoiceName(inv)} (${formatMoney(inv.totalCents)}, ${lines.length} lines)`, log: { action: 'invoice.deleted', subjectType: 'invoice', subjectId: inv.id, clientId: inv.clientId } });
      return { ok: true };
    },
  },
];

/* ---------- Closing the plan ---------- */

const submitPlan: ToolDef = {
  name: 'submit_plan',
  description:
    'Call once, after staging every change for this request, to send the plan to the admin for approval. Declare how many records you intend to create, update and delete; the portal checks your count against what was staged and rejects the plan if they differ (then all staged changes are discarded and you must stage them again). Nothing is written until the admin presses Apply.',
  input_schema: obj(
    {
      summary: text('One short sentence describing the plan, e.g. "Mark 3 Acme website tasks done and add a launch milestone".', 200),
      creates: { type: 'integer', minimum: 0, maximum: 1000, description: 'Records you intend to create.' },
      updates: { type: 'integer', minimum: 0, maximum: 1000, description: 'Records you intend to change.' },
      deletes: { type: 'integer', minimum: 0, maximum: 1000, description: 'Records you intend to delete.' },
    },
    ['summary', 'creates', 'updates', 'deletes'],
  ),
  async run({ summary, creates, updates, deletes }, ctx) {
    const { stage } = ctx;
    if (ctx.submitted) throw new ToolError(`Plan ${ctx.submitted.number} was already submitted in this reply.`);
    if (stage.changes.length === 0) throw new ToolError('No changes are staged. Use the change tools first, or just answer the admin if nothing needs to change.');
    const declared = { creates, updates, deletes };
    const actual = stage.counts();
    const limits = site.assistant;
    const problem =
      actual.creates !== creates || actual.updates !== updates || actual.deletes !== deletes
        ? `You declared ${creates} creates, ${updates} updates and ${deletes} deletes, but the staged changes are ${actual.creates} creates, ${actual.updates} updates and ${actual.deletes} deletes:\n${stage.changes.map((c) => `- ${c.kind}: ${c.text}`).join('\n')}`
        : stage.changes.length > limits.maxChangesPerPlan
          ? `A plan can hold at most ${limits.maxChangesPerPlan} changes; this one has ${stage.changes.length}. Split the work: do the first part now and tell the admin what's left.`
          : actual.deletes > limits.maxDeletesPerPlan
            ? `A plan can delete at most ${limits.maxDeletesPerPlan} records; this one deletes ${actual.deletes}. Delete fewer, or ask the admin to do large clean-ups by hand.`
            : null;
    if (problem) {
      stage.clear();
      throw new ToolError(`${problem}\nAll staged changes were discarded. Work out what the admin actually wants, stage the changes again, and call submit_plan with an honest count.`);
    }
    ctx.submitted = await ctx.savePlan(summary.trim(), declared);
    return {
      plan: ctx.submitted.number,
      status: 'waiting for the admin',
      note: 'Nothing has changed yet. The admin sees the plan with Apply and Cancel buttons. Tell them in a sentence or two what it will do. Do not say it is done.',
    };
  },
};

export const TOOLS: ToolDef[] = [...lookups, ...changes, submitPlan];
const byName = new Map(TOOLS.map((t) => [t.name, t]));

/** Tool definitions in the shape the Claude API expects (stable order, so the prompt cache keeps working). */
export const toolDefinitions = TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as Record<string, unknown> & { type: 'object' } }));

/**
 * Runs one tool call. Returns the result text and whether it's an error.
 * Bad input and ToolErrors go back to Claude to fix; unexpected errors are
 * reported to it without internal details.
 */
export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const tool = byName.get(name);
  if (!tool) return { content: `There is no tool called ${name}.`, isError: true };
  const problems = validate(input, tool.input_schema);
  if (problems.length) return { content: `Invalid input, nothing was done:\n- ${problems.join('\n- ')}`, isError: true };
  if (tool.write && ctx.submitted) return { content: `Plan ${ctx.submitted.number} was already submitted; further changes must wait for the admin's next message.`, isError: true };
  try {
    return { content: JSON.stringify(await tool.run(input, ctx)), isError: false };
  } catch (err) {
    if (err instanceof ToolError) return { content: err.message, isError: true };
    console.error(`assistant tool ${name} failed`, err);
    const msg = err instanceof Error ? err.message : String(err);
    // Stage errors (e.g. "already being deleted") are safe to pass on; anything else stays generic.
    return { content: /in this plan|not found/.test(msg) ? msg : 'That tool failed unexpectedly. Tell the admin; do not retry it more than once.', isError: true };
  }
}
