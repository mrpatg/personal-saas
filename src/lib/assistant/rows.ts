/**
 * Row operations: the only way the AI assistant changes the database.
 *
 * Every change Claude proposes is compiled (in tools.ts) into a list of
 * single-row operations on a fixed set of tables, each carrying a snapshot of
 * the row as it was. That gives us three guardrails for free:
 *
 * - Nothing is open-ended: one operation touches exactly one row by id, so
 *   "rows written" can be predicted before applying and checked after.
 * - Applying runs as one D1 batch, which is all-or-nothing.
 * - Undo is mechanical: run the inverse operations (delete what was inserted,
 *   put back what was updated or deleted) from the snapshots.
 */
import { eq, getTableColumns } from 'drizzle-orm';
import { getDb, schema } from '../../db';

/** Tables the assistant may write to. Anything else is out of reach. */
export const TABLES = {
  user: schema.user,
  account: schema.account,
  project: schema.project,
  task: schema.task,
  task_comment: schema.taskComment,
  work_entry: schema.workEntry,
  invoice: schema.invoice,
  invoice_line: schema.invoiceLine,
  milestone: schema.milestone,
  client_note: schema.clientNote,
} as const;
export type TableName = keyof typeof TABLES;

export type Row = Record<string, unknown>;

export type RowOp =
  | { op: 'insert'; table: TableName; id: string; row: Row }
  | { op: 'update'; table: TableName; id: string; set: Row; before: Row }
  | { op: 'delete'; table: TableName; id: string; before: Row };

/* eslint-disable @typescript-eslint/no-explicit-any -- the table is chosen at run time */
const tableOf = (name: TableName) => TABLES[name] as any;

/**
 * Plans are stored as JSON, which turns dates into strings. This turns them
 * back into Date objects for the timestamp columns before writing.
 */
export function revive(table: TableName, row: Row): Row {
  const columns = getTableColumns(TABLES[table]) as Record<string, { columnType: string }>;
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    const col = columns[key];
    if (!col) continue; // ignore anything that isn't a real column
    out[key] = col.columnType === 'SQLiteTimestamp' && value != null && !(value instanceof Date) ? new Date(value as string | number) : value;
  }
  return out;
}

/** The current row, or null. */
export async function readRow(table: TableName, id: string): Promise<Row | null> {
  const t = tableOf(table);
  return ((await getDb().select().from(t).where(eq(t.id, id)).get()) as Row | undefined) ?? null;
}

const stamp = (row: Row | null): number | null => {
  const v = row?.updatedAt;
  if (v == null) return null;
  return v instanceof Date ? v.getTime() : new Date(v as string).getTime();
};

/** Rows written per operation: always one. */
export const expectedWrites = (ops: RowOp[]) => ops.length;

/**
 * Checks that the rows a plan will update or delete haven't changed since
 * the plan was made (someone edited them by hand in the meantime). Returns a
 * list of problems; empty means safe to apply.
 */
export async function staleRows(ops: RowOp[]): Promise<string[]> {
  const problems: string[] = [];
  for (const o of ops) {
    const current = await readRow(o.table, o.id);
    if (o.op === 'insert') {
      if (current) problems.push(`${o.table} ${o.id} already exists`);
    } else if (!current) {
      problems.push(`${o.table} ${o.id} no longer exists`);
    } else if (stamp(current) !== stamp(o.before)) {
      problems.push(`${o.table} ${o.id} was changed after the plan was made`);
    }
  }
  return problems;
}

/** The operations that reverse `ops`, in reverse order. */
export function inverse(ops: RowOp[]): RowOp[] {
  return [...ops].reverse().map((o): RowOp => {
    if (o.op === 'insert') return { op: 'delete', table: o.table, id: o.id, before: o.row };
    if (o.op === 'delete') return { op: 'insert', table: o.table, id: o.id, row: o.before };
    return { op: 'update', table: o.table, id: o.id, set: o.before, before: o.set };
  });
}

/**
 * Runs the operations as one batch (all or nothing) and returns how many
 * rows the database says were written.
 */
export async function execute(ops: RowOp[]): Promise<number> {
  if (ops.length === 0) return 0;
  const db = getDb();
  const statements = ops.map((o) => {
    const t = tableOf(o.table);
    if (o.op === 'insert') return db.insert(t).values(revive(o.table, o.row));
    if (o.op === 'update') return db.update(t).set(revive(o.table, o.set)).where(eq(t.id, o.id));
    return db.delete(t).where(eq(t.id, o.id));
  });
  const results = (await db.batch(statements as [any, ...any[]])) as { meta?: { changes?: number } }[];
  return results.reduce((n, r) => n + (r?.meta?.changes ?? 0), 0);
}

/** updatedAt of each inserted or updated row after applying, so undo can tell if they've changed since. */
export async function afterStamps(ops: RowOp[]): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const o of ops) {
    if (o.op === 'delete') continue;
    out[`${o.table}:${o.id}`] = stamp(await readRow(o.table, o.id));
  }
  return out;
}

/** Problems that would make undoing unsafe: rows edited (or removed) since the plan was applied. */
export async function changedSince(ops: RowOp[], stamps: Record<string, number | null>): Promise<string[]> {
  const problems: string[] = [];
  for (const o of ops) {
    const current = await readRow(o.table, o.id);
    if (o.op === 'delete') {
      if (current) problems.push(`${o.table} ${o.id} exists again`);
      continue;
    }
    if (!current) problems.push(`${o.table} ${o.id} has been deleted since`);
    else if (stamp(current) !== stamps[`${o.table}:${o.id}`]) problems.push(`${o.table} ${o.id} has been edited since`);
  }
  return problems;
}
