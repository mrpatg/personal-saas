/**
 * Private notes about a client. Only admins can read or write them (the
 * Notes pop-up on /admin/clients); they're never shown to clients.
 */
import { desc, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../db';

export type ClientNote = typeof schema.clientNote.$inferSelect;
export const NOTE_MAX = 10_000;

/** A client's notes, newest first, with the author's name. */
export function clientNotes(clientId: string) {
  return getDb()
    .select({ note: schema.clientNote, authorName: schema.user.name })
    .from(schema.clientNote)
    .leftJoin(schema.user, eq(schema.clientNote.authorId, schema.user.id))
    .where(eq(schema.clientNote.clientId, clientId))
    .orderBy(desc(schema.clientNote.createdAt))
    .all();
}

/** How many notes each client has. */
export async function noteCounts(): Promise<Map<string, number>> {
  const rows = await getDb()
    .select({ clientId: schema.clientNote.clientId, n: sql<number>`count(*)` })
    .from(schema.clientNote)
    .groupBy(schema.clientNote.clientId)
    .all();
  return new Map(rows.map((r) => [r.clientId, r.n]));
}

export async function clientNoteCount(clientId: string): Promise<number> {
  const row = await getDb()
    .select({ n: sql<number>`count(*)` })
    .from(schema.clientNote)
    .where(eq(schema.clientNote.clientId, clientId))
    .get();
  return row?.n ?? 0;
}
