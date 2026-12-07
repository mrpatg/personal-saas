/**
 * Safe removal of projects and clients.
 *
 * - Deleting a project moves its unfinished tasks (with their comments, work
 *   and the milestones tied to them) to another project first. Projects with
 *   invoices, or with time/costs on the tasks that would be deleted, can't be
 *   deleted: archive them instead.
 * - Removing a client moves their projects to another client first. Projects
 *   with invoices stay with the original client, because an invoice records
 *   who was billed. A client with invoices is archived (sign-in off, hidden
 *   from lists, everything kept) instead of deleted.
 */
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { getDb, schema } from '../db';
import { ROLES } from './auth';
import { deleteImage } from './media';
import { nextTaskPosition } from './projects';

export class RemovalError extends Error {}

type Project = typeof schema.project.$inferSelect;
type User = typeof schema.user.$inferSelect;

/* ---------- Projects ---------- */

/** Projects unfinished tasks can be moved to: any project that isn't archived, except this one. */
export function taskDestinations(exceptProjectId: string) {
  return getDb()
    .select({ id: schema.project.id, name: schema.project.name, clientName: schema.user.name })
    .from(schema.project)
    .innerJoin(schema.user, eq(schema.project.clientId, schema.user.id))
    .where(and(ne(schema.project.id, exceptProjectId), ne(schema.project.status, 'archived')))
    .orderBy(asc(schema.user.name), asc(schema.project.name))
    .all();
}

/**
 * Deletes a project after moving its unfinished tasks to `targetProjectId`.
 * Finished tasks, their comments and milestones not tied to a moved task are
 * deleted with it. Returns how many tasks moved and where.
 */
export async function deleteProject(project: Project, targetProjectId: string | null): Promise<{ moved: number; target: Project | null }> {
  const db = getDb();
  const invoices = await db.select({ n: sql<number>`count(*)` }).from(schema.invoice).where(eq(schema.invoice.projectId, project.id)).get();
  if (invoices?.n) throw new RemovalError('This project has invoices, so it can’t be deleted. Set its status to Archived instead; it stays findable under “Show archived”.');

  const tasks = await db.select().from(schema.task).where(eq(schema.task.projectId, project.id)).orderBy(asc(schema.task.position), asc(schema.task.createdAt)).all();
  const unfinished = tasks.filter((t) => t.status !== 'done');
  const finishedIds = tasks.filter((t) => t.status === 'done').map((t) => t.id);

  let target: Project | null = null;
  if (unfinished.length) {
    if (!targetProjectId) throw new RemovalError(`This project has ${unfinished.length} unfinished task${unfinished.length === 1 ? '' : 's'}. Choose a project to move ${unfinished.length === 1 ? 'it' : 'them'} to first.`);
    target = (await db.select().from(schema.project).where(eq(schema.project.id, targetProjectId)).get()) ?? null;
    if (!target || target.id === project.id || target.status === 'archived') throw new RemovalError('Choose another project (not archived) to move the unfinished tasks to.');
  }

  if (finishedIds.length) {
    const logged = await db.select({ n: sql<number>`count(*)` }).from(schema.workEntry).where(inArray(schema.workEntry.taskId, finishedIds)).get();
    if (logged?.n) throw new RemovalError('Some finished tasks have time or costs logged, so this project can’t be deleted. Set its status to Archived instead.');
  }

  const movedIds = unfinished.map((t) => t.id);
  const statements = [];
  if (target && movedIds.length) {
    const start = await nextTaskPosition(target.id);
    for (const [i, t] of unfinished.entries()) {
      statements.push(db.update(schema.task).set({ projectId: target.id, position: start + i }).where(eq(schema.task.id, t.id)));
    }
    // Milestones tied to a moved task go with it.
    statements.push(db.update(schema.milestone).set({ projectId: target.id }).where(inArray(schema.milestone.taskId, movedIds)));
  }
  // Tasks left behind are removed with it (ON DELETE CASCADE).
  statements.push(db.delete(schema.project).where(eq(schema.project.id, project.id)));
  await db.batch(statements as [(typeof statements)[0], ...typeof statements]);
  await deleteImage(project.image);
  return { moved: movedIds.length, target };
}

/* ---------- Clients ---------- */

/** What a client has, for the Remove screen. */
export async function clientFootprint(clientId: string) {
  const db = getDb();
  const projects = await db.select().from(schema.project).where(eq(schema.project.clientId, clientId)).orderBy(asc(schema.project.name)).all();
  const invoiceRows = await db
    .select({ projectId: schema.invoice.projectId, n: sql<number>`count(*)` })
    .from(schema.invoice)
    .where(eq(schema.invoice.clientId, clientId))
    .groupBy(schema.invoice.projectId)
    .all();
  const invoicesByProject = new Map(invoiceRows.map((r) => [r.projectId, r.n]));
  const invoiceCount = invoiceRows.reduce((n, r) => n + r.n, 0);
  const openTasks = await db
    .select({ projectId: schema.task.projectId, n: sql<number>`count(*)` })
    .from(schema.task)
    .innerJoin(schema.project, eq(schema.task.projectId, schema.project.id))
    .where(and(eq(schema.project.clientId, clientId), ne(schema.task.status, 'done')))
    .groupBy(schema.task.projectId)
    .all();
  const openByProject = new Map(openTasks.map((r) => [r.projectId, r.n]));
  const comments = await db.select({ n: sql<number>`count(*)` }).from(schema.taskComment).where(eq(schema.taskComment.authorId, clientId)).get();
  const notes = await db.select({ n: sql<number>`count(*)` }).from(schema.clientNote).where(eq(schema.clientNote.clientId, clientId)).get();
  return {
    projects: projects.map((p) => ({
      ...p,
      invoiceCount: invoicesByProject.get(p.id) ?? 0,
      openTasks: openByProject.get(p.id) ?? 0,
      /** Projects with invoices stay with this client. */
      movable: !invoicesByProject.get(p.id),
    })),
    invoiceCount,
    commentCount: comments?.n ?? 0,
    noteCount: notes?.n ?? 0,
  };
}

/** Other clients that can take over projects (active and not archived). */
export function transferTargets(exceptClientId: string) {
  return getDb()
    .select({ id: schema.user.id, name: schema.user.name, company: schema.user.company })
    .from(schema.user)
    .where(and(eq(schema.user.role, ROLES.client), ne(schema.user.id, exceptClientId), ne(schema.user.banned, true)))
    .orderBy(asc(schema.user.name))
    .all();
}

export interface ClientRemovalResult {
  mode: 'deleted' | 'archived';
  movedProjects: Project[];
  keptProjects: Project[];
  target: User | null;
}

/**
 * Moves the client's movable projects to `targetClientId`, then deletes the
 * client (only when nothing is left: no invoices, no projects) or archives
 * them (projects left behind are archived too).
 */
export async function removeClient(client: User, opts: { targetClientId: string | null; mode: 'delete' | 'archive' }): Promise<ClientRemovalResult> {
  const db = getDb();
  if (client.role !== ROLES.client) throw new RemovalError('Only client accounts can be removed here.');
  const fp = await clientFootprint(client.id);
  const movable = fp.projects.filter((p) => p.movable);
  const kept = fp.projects.filter((p) => !p.movable);

  let target: User | null = null;
  if (opts.targetClientId) {
    target = (await db.select().from(schema.user).where(eq(schema.user.id, opts.targetClientId)).get()) ?? null;
    if (!target || target.id === client.id || target.role !== ROLES.client || target.banned) throw new RemovalError('Choose another active client to take over the projects.');
  }

  if (opts.mode === 'delete') {
    if (fp.invoiceCount) throw new RemovalError(`${client.name} has ${fp.invoiceCount} invoice${fp.invoiceCount === 1 ? '' : 's'}, so they can’t be deleted. Archive them instead: everything is kept and they can’t sign in.`);
    if (movable.length && !target) throw new RemovalError(`${client.name} has ${movable.length} project${movable.length === 1 ? '' : 's'}. Choose a client to move ${movable.length === 1 ? 'it' : 'them'} to first.`);
  }

  const movedProjects = target ? movable : [];
  const statements = [];
  if (target && movedProjects.length) {
    statements.push(db.update(schema.project).set({ clientId: target.id }).where(inArray(schema.project.id, movedProjects.map((p) => p.id))));
  }
  const left = [...kept, ...(target ? [] : movable)];
  if (opts.mode === 'delete') {
    // Sessions, sign-ins, their comments and private notes go with the account (ON DELETE CASCADE).
    statements.push(db.delete(schema.user).where(eq(schema.user.id, client.id)));
  } else {
    const leftIds = left.filter((p) => p.status !== 'archived').map((p) => p.id);
    if (leftIds.length) statements.push(db.update(schema.project).set({ status: 'archived' }).where(inArray(schema.project.id, leftIds)));
    statements.push(
      db.update(schema.user).set({ archivedAt: new Date(), banned: true, banReason: 'Archived by admin' }).where(eq(schema.user.id, client.id)),
      db.delete(schema.session).where(eq(schema.session.userId, client.id)),
    );
  }
  await db.batch(statements as [(typeof statements)[0], ...typeof statements]);
  if (opts.mode === 'delete') await deleteImage(client.image);
  return { mode: opts.mode === 'delete' ? 'deleted' : 'archived', movedProjects, keptProjects: left, target };
}

/** Brings an archived client back: can sign in again and shows in lists. Their projects stay archived until you change them. */
export async function restoreClient(client: User) {
  await getDb().update(schema.user).set({ archivedAt: null, banned: false, banReason: null, banExpires: null }).where(eq(schema.user.id, client.id)).run();
}
