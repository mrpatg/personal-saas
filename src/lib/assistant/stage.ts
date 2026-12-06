/**
 * The staging area for one assistant reply. Write tools don't touch the
 * database: they add row operations here (merging repeated edits to the same
 * row), plus a readable "change" for the admin. submit_plan then saves it all
 * as a pending plan.
 */
import { readRow, type Row, type RowOp, type TableName } from './rows';
import type { SubjectType } from '../activity';

export type ChangeKind = 'create' | 'update' | 'delete';

/** One change as the admin sees it in the plan, e.g. "Mark task “Logo” done". */
export interface Change {
  kind: ChangeKind;
  text: string;
  /** Before/after values for updates (and the values of a new record). */
  fields?: { label: string; before?: string | null; after: string | null }[];
  /** For the activity log once applied. */
  log?: { action: string; subjectType?: SubjectType; subjectId?: string; clientId?: string | null };
}

export class Stage {
  ops: RowOp[] = [];
  changes: Change[] = [];

  private find(table: TableName, id: string) {
    return this.ops.find((o) => o.table === table && o.id === id);
  }

  /** The row as it will be once the staged changes are applied (null if missing or deleted). */
  async get<T = Row>(table: TableName, id: string): Promise<T | null> {
    const staged = this.find(table, id);
    if (staged?.op === 'insert') return staged.row as T;
    if (staged?.op === 'delete') return null;
    const row = await readRow(table, id);
    if (!row) return null;
    return (staged?.op === 'update' ? { ...row, ...staged.set } : row) as T;
  }

  /** True if this row is created by the current plan. */
  isNew(table: TableName, id: string) {
    return this.find(table, id)?.op === 'insert';
  }

  /** Staged inserts for a table, e.g. lines being added to an invoice. */
  inserted(table: TableName): Row[] {
    return this.ops.filter((o): o is Extract<RowOp, { op: 'insert' }> => o.op === 'insert' && o.table === table).map((o) => o.row);
  }

  insert(table: TableName, row: Row & { id: string }) {
    this.ops.push({ op: 'insert', table, id: row.id, row });
  }

  /** Stages an update; repeated updates to one row (or to a row this plan creates) are merged. */
  async update(table: TableName, id: string, set: Row) {
    const staged = this.find(table, id);
    if (staged?.op === 'insert') staged.row = { ...staged.row, ...set };
    else if (staged?.op === 'update') staged.set = { ...staged.set, ...set };
    else if (staged?.op === 'delete') throw new Error(`${table} ${id} is already being deleted in this plan.`);
    else {
      const before = await readRow(table, id);
      if (!before) throw new Error(`${table} ${id} not found.`);
      this.ops.push({ op: 'update', table, id, set: { ...set, updatedAt: new Date() }, before });
    }
  }

  async remove(table: TableName, id: string) {
    const staged = this.find(table, id);
    if (staged) throw new Error(`${table} ${id} is already changed by this plan; it can't also be deleted.`);
    const before = await readRow(table, id);
    if (!before) throw new Error(`${table} ${id} not found.`);
    this.ops.push({ op: 'delete', table, id, before });
  }

  add(change: Change) {
    this.changes.push(change);
  }

  counts() {
    const c = { creates: 0, updates: 0, deletes: 0 };
    for (const ch of this.changes) c[`${ch.kind}s` as const]++;
    return c;
  }

  clear() {
    this.ops = [];
    this.changes = [];
  }
}
