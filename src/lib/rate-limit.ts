/**
 * Simple attempt counting in D1 (works across all Worker instances, unlike
 * an in-memory counter). Use it to slow down password guessing and abuse of
 * public forms:
 *
 *   if (await isLimited(`login:ip:${ip}`, LIMITS.loginPerIp)) return error;
 *   await recordAttempt(`login:ip:${ip}`);
 */
import { and, count, eq, gte, lt } from 'drizzle-orm';
import { getDb, schema } from '../db';

export interface Limit {
  max: number;
  windowMinutes: number;
}

export const LIMITS = {
  /** Failed sign-ins from one IP address. */
  loginPerIp: { max: 20, windowMinutes: 15 },
  /** Failed sign-ins for one email address, from anywhere. */
  loginPerEmail: { max: 8, windowMinutes: 15 },
  /** Password reset requests from one IP address. */
  resetPerIp: { max: 5, windowMinutes: 60 },
  /** Checkout pages started from one IP address. */
  checkoutPerIp: { max: 15, windowMinutes: 60 },
} satisfies Record<string, Limit>;

/** The visitor's IP address (Cloudflare sets this header), or null locally. */
export function clientIp(request: Request): string | null {
  return request.headers.get('cf-connecting-ip');
}

/** True when `key` already has `max` attempts inside the window. */
export async function isLimited(key: string, limit: Limit): Promise<boolean> {
  try {
    const t = schema.rateLimit;
    const since = new Date(Date.now() - limit.windowMinutes * 60_000);
    const row = await getDb().select({ n: count() }).from(t).where(and(eq(t.key, key), gte(t.createdAt, since))).get();
    return (row?.n ?? 0) >= limit.max;
  } catch (err) {
    // Never lock people out because the counter itself failed.
    console.error('Rate limit check failed', err);
    return false;
  }
}

/** Counts one attempt for `key`, and now and then clears rows older than a day. */
export async function recordAttempt(key: string): Promise<void> {
  try {
    const db = getDb();
    await db.insert(schema.rateLimit).values({ key, createdAt: new Date() }).run();
    if (Math.random() < 0.05) {
      await db.delete(schema.rateLimit).where(lt(schema.rateLimit.createdAt, new Date(Date.now() - 24 * 60 * 60_000))).run();
    }
  } catch (err) {
    console.error('Rate limit record failed', err);
  }
}

/** Forgets the attempts for `key` (e.g. after a successful sign-in). */
export async function clearAttempts(key: string): Promise<void> {
  try {
    await getDb().delete(schema.rateLimit).where(eq(schema.rateLimit.key, key)).run();
  } catch (err) {
    console.error('Rate limit clear failed', err);
  }
}
