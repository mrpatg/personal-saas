/**
 * Plans: changes Claude proposed, waiting for (or past) the admin's decision.
 *
 * Lifecycle: pending → applied → (undone), or pending → cancelled, or
 * pending → failed (rows changed in the meantime, or the database wrote a
 * different number of rows than planned, in which case the plan is rolled
 * back automatically).
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../../db';
import { logActivity, type Actor } from '../activity';
import { afterStamps, changedSince, execute, expectedWrites, inverse, staleRows, type RowOp } from './rows';
import type { Change, Stage } from './stage';
import type { Counts } from './tools';

export type Plan = typeof schema.aiPlan.$inferSelect;

interface PlanBody {
  changes: Change[];
  ops: RowOp[];
  /** Counts worked out by the code, to show next to Claude's declared ones. */
  planned: Counts;
}

export interface PlanResult {
  /** Rows the database reported writing. */
  written?: number;
  expected?: number;
  /** updatedAt of rows after applying, so undo can detect later edits. */
  stamps?: Record<string, number | null>;
  error?: string;
  undoneWritten?: number;
}

export interface PlanView extends Omit<Plan, 'declared' | 'changes' | 'result'> {
  declared: Counts;
  body: PlanBody;
  result: PlanResult | null;
}

export function parsePlan(p: Plan): PlanView {
  return { ...p, declared: JSON.parse(p.declared), body: JSON.parse(p.changes), result: p.result ? JSON.parse(p.result) : null };
}

export async function createPlan(opts: { conversationId: string; stage: Stage; summary: string; declared: Counts; adminId: string }) {
  const db = getDb();
  const row = await db.select({ max: sql<number | null>`max(${schema.aiPlan.number})` }).from(schema.aiPlan).get();
  const plan = { id: crypto.randomUUID(), number: (row?.max ?? 0) + 1 };
  const body: PlanBody = { changes: opts.stage.changes, ops: opts.stage.ops, planned: opts.stage.counts() };
  await db
    .insert(schema.aiPlan)
    .values({ ...plan, conversationId: opts.conversationId, summary: opts.summary, declared: JSON.stringify(opts.declared), changes: JSON.stringify(body), createdById: opts.adminId })
    .run();
  return plan;
}

export async function plansFor(conversationId: string): Promise<PlanView[]> {
  const rows = await getDb().select().from(schema.aiPlan).where(eq(schema.aiPlan.conversationId, conversationId)).orderBy(schema.aiPlan.createdAt).all();
  return rows.map(parsePlan);
}

export async function getPlan(id: string): Promise<PlanView | null> {
  const row = await getDb().select().from(schema.aiPlan).where(eq(schema.aiPlan.id, id)).get();
  return row ? parsePlan(row) : null;
}

/** Cancels any plan still waiting in a conversation (a new message supersedes it). */
export async function cancelPending(conversationId: string) {
  await getDb()
    .update(schema.aiPlan)
    .set({ status: 'cancelled', decidedAt: new Date() })
    .where(and(eq(schema.aiPlan.conversationId, conversationId), eq(schema.aiPlan.status, 'pending')))
    .run();
}

async function setStatus(plan: PlanView, status: Plan['status'], result: PlanResult, extra: Partial<Plan> = {}) {
  await getDb()
    .update(schema.aiPlan)
    .set({ status, result: JSON.stringify(result), ...extra })
    .where(eq(schema.aiPlan.id, plan.id))
    .run();
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export type Outcome = { ok: true; message: string } | { ok: false; error: string };

/**
 * Applies a pending plan: checks nothing changed since it was made, writes
 * every row in one batch, then compares rows written with rows expected.
 */
export async function applyPlan(plan: PlanView, admin: Actor & { id: string }, request: Request): Promise<Outcome> {
  if (plan.status !== 'pending') return { ok: false, error: `Plan ${plan.number} is ${plan.status}, not waiting.` };
  const { ops, changes } = plan.body;
  const expected = expectedWrites(ops);

  const stale = await staleRows(ops);
  if (stale.length) {
    const error = `Not applied: ${stale.slice(0, 3).join('; ')}. Ask the assistant again so it works from the current data.`;
    await setStatus(plan, 'failed', { expected, error }, { decidedAt: new Date() });
    await logActivity(admin, { action: 'ai.plan_failed', summary: `AI plan ${plan.number} was not applied: data changed since it was made` }, request);
    return { ok: false, error };
  }

  let written: number;
  try {
    written = await execute(ops);
  } catch (err) {
    const error = `Not applied: the database refused it (${err instanceof Error ? err.message : String(err)}). Nothing was changed.`;
    await setStatus(plan, 'failed', { expected, error }, { decidedAt: new Date() });
    await logActivity(admin, { action: 'ai.plan_failed', summary: `AI plan ${plan.number} failed: the database refused it` }, request);
    return { ok: false, error };
  }

  if (written !== expected) {
    // Declared vs actual didn't match: put everything back.
    let reverted = 'and were rolled back';
    try {
      await execute(inverse(ops));
    } catch (err) {
      reverted = `and rolling back failed (${err instanceof Error ? err.message : String(err)}); check the data`;
      console.error('AI plan rollback failed', err);
    }
    const error = `Expected to write ${plural(expected, 'row')} but the database wrote ${written}, ${reverted}.`;
    await setStatus(plan, 'failed', { expected, written, error }, { decidedAt: new Date() });
    await logActivity(admin, { action: 'ai.plan_failed', summary: `AI plan ${plan.number}: ${error}` }, request);
    return { ok: false, error };
  }

  const stamps = await afterStamps(ops);
  await setStatus(plan, 'applied', { expected, written, stamps }, { decidedAt: new Date() });
  await logActivity(admin, { action: 'ai.plan_applied', summary: `Applied AI plan ${plan.number}: ${plan.summary} (${plural(changes.length, 'change')}, ${plural(written, 'row')} written)` }, request);
  for (const c of changes) {
    if (c.log) await logActivity(admin, { action: c.log.action, summary: `${c.text} (AI plan ${plan.number})`, subjectType: c.log.subjectType, subjectId: c.log.subjectId, clientId: c.log.clientId }, request);
  }
  return { ok: true, message: `Plan ${plan.number} applied: ${plural(changes.length, 'change')}, ${plural(written, 'row')} written, as expected.` };
}

export async function cancelPlan(plan: PlanView, admin: Actor, request: Request): Promise<Outcome> {
  if (plan.status !== 'pending') return { ok: false, error: `Plan ${plan.number} is ${plan.status}, not waiting.` };
  await setStatus(plan, 'cancelled', {}, { decidedAt: new Date() });
  await logActivity(admin, { action: 'ai.plan_cancelled', summary: `Cancelled AI plan ${plan.number}: ${plan.summary}` }, request);
  return { ok: true, message: `Plan ${plan.number} cancelled. Nothing was changed.` };
}

/** Puts back every row an applied plan touched, if none of them changed since. */
export async function undoPlan(plan: PlanView, admin: Actor, request: Request): Promise<Outcome> {
  if (plan.status !== 'applied') return { ok: false, error: `Only applied plans can be undone; plan ${plan.number} is ${plan.status}.` };
  const { ops } = plan.body;
  const problems = await changedSince(ops, plan.result?.stamps ?? {});
  if (problems.length) return { ok: false, error: `Can't undo plan ${plan.number} safely: ${problems.slice(0, 3).join('; ')}. Change those records by hand instead.` };
  let written: number;
  try {
    written = await execute(inverse(ops));
  } catch (err) {
    return { ok: false, error: `Can't undo plan ${plan.number}: the database refused it (${err instanceof Error ? err.message : String(err)}). Nothing was changed.` };
  }
  await setStatus(plan, 'undone', { ...plan.result, undoneWritten: written }, { undoneAt: new Date() });
  await logActivity(admin, { action: 'ai.plan_undone', summary: `Undid AI plan ${plan.number}: ${plan.summary} (${plural(written, 'row')} restored)` }, request);
  return { ok: true, message: `Plan ${plan.number} undone. ${plural(written, 'row')} restored.` };
}

/** Latest plans across all conversations, for the history list. */
export function recentPlans(limit = 20) {
  return getDb().select().from(schema.aiPlan).orderBy(desc(schema.aiPlan.createdAt)).limit(limit).all();
}
