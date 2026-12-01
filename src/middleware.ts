import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { getAuth, homeFor, ROLES } from './lib/auth';
import { canonicalRedirect } from './lib/canonical';
import { LIMITS, clientIp, isLimited, recordAttempt } from './lib/rate-limit';

/** Path prefixes and who may open them. Anything not listed is public. */
const protectedAreas: { prefix: string; allow: (role: string | null | undefined) => boolean }[] = [
  { prefix: '/admin', allow: (role) => role === ROLES.admin },
  { prefix: '/app', allow: (role) => role === ROLES.client || role === ROLES.admin },
];

/** Better Auth's own sign-in and reset endpoints get the same per-IP limit as the sign-in form. */
const limitedAuthPaths = ['/api/auth/sign-in/', '/api/auth/request-password-reset', '/api/auth/forget-password'];

/**
 * Standard browser security headers for every page: no framing (clickjacking),
 * no MIME sniffing, a tight referrer policy, HTTPS only, and no camera,
 * microphone or location access.
 */
function secure(response: Response, url: URL): Response {
  try {
    const h = response.headers;
    h.set('x-content-type-options', 'nosniff');
    h.set('x-frame-options', 'DENY');
    h.set('referrer-policy', 'strict-origin-when-cross-origin');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    h.set('content-security-policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    if (url.protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  } catch {
    // Some responses have read-only headers; they're served as they are.
  }
  return response;
}

function matches(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Loads the session into Astro.locals and guards protected areas:
 * signed-out visitors go to /login, signed-in users without access go to
 * their own home.
 */
export const onRequest = defineMiddleware(async (context, next) => secure(await handle(context, next), context.url));

async function handle(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const path = context.url.pathname;
  // Other custom domains (old portal subdomain, www) go to the main one.
  const canonical = canonicalRedirect(context.url, context.request.method, String(env.PRIMARY_HOST ?? ''), String(env.AUTH_HOSTS ?? '').split(','));
  if (canonical) return context.redirect(canonical, 301);

  // Auth API handles its own sessions; static/public files need no lookup.
  if (path.startsWith('/api/auth/')) {
    const ip = clientIp(context.request);
    if (context.request.method === 'POST' && ip && limitedAuthPaths.some((p) => path.startsWith(p))) {
      const key = `login:ip:${ip}`;
      if (await isLimited(key, LIMITS.loginPerIp)) return new Response('Too many attempts. Please wait and try again.', { status: 429 });
      const response = await next();
      if (!response.ok) await recordAttempt(key);
      return response;
    }
    return next();
  }

  // If auth is misconfigured (e.g. missing secret), treat everyone as signed
  // out so public pages still load; protected pages then fail at /login.
  let result: Awaited<ReturnType<ReturnType<typeof getAuth>['api']['getSession']>> = null;
  try {
    result = await getAuth().api.getSession({ headers: context.request.headers });
  } catch (err) {
    console.error('Session lookup failed', err);
  }
  context.locals.user = result?.user ?? null;
  context.locals.session = result?.session ?? null;

  const area = protectedAreas.find((a) => matches(path, a.prefix));
  if (area) {
    const user = context.locals.user;
    if (!user) {
      const target = encodeURIComponent(path + context.url.search);
      return context.redirect(`/login?next=${target}`);
    }
    if (!area.allow(user.role)) return context.redirect(homeFor(user));
  }

  const response = await next();
  if (area) response.headers.set('cache-control', 'private, no-store');
  return response;
}
