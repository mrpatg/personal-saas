/**
 * Form handler for milestones, shared by the project, task and calendar
 * pages. Posts here, then redirects back to `return` with a notice (or an
 * error) in the query string. Admins only (see src/middleware.ts).
 */
import type { APIRoute } from 'astro';
import { field, safeRedirect } from '../../lib/auth-helpers';
import { handleMilestoneForm, milestoneIntent } from '../../lib/milestones';

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const admin = locals.user!;
  const form = await request.formData();
  const back = safeRedirect(field(form, 'return'), '/admin/calendar');
  const result = await handleMilestoneForm(form, admin, request);
  const url = new URL(back, 'http://x');
  url.searchParams.set(result.ok ? 'm_notice' : 'm_error', result.ok ? result.message : result.error);
  url.hash = result.ok && milestoneIntent(form) !== 'delete-milestone' ? `milestone-${result.milestone.id}` : url.hash || 'milestones';
  return redirect(`${url.pathname}${url.search}${url.hash}`, 303);
};
