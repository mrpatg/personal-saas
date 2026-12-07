/**
 * End-to-end regression tests for the portal. They run in order on an empty
 * database: set up the admin, add clients, run a project, bill it, get paid.
 * If a change breaks any of these features, `npm test` (and the PR check) fails.
 */
import { test, expect, type Page } from '@playwright/test';
import { ADMIN, CLIENT, OTHER, alert, expectNoSidewaysScroll, notice, signIn, sql, stripeSignature } from './helpers';
import { call, say, startMockClaude, toolResults } from './mock-claude';
import { execSync, spawnSync } from 'node:child_process';

test.describe.configure({ mode: 'serial' });

let admin: Page;
let client: Page;
const ids: Record<string, string> = {};
let claude: ReturnType<typeof startMockClaude>;

test.beforeAll(async ({ browser }) => {
  claude = startMockClaude();
  admin = await (await browser.newContext()).newPage();
  client = await (await browser.newContext({ viewport: { width: 375, height: 812 } })).newPage();
});

test.afterAll(async () => {
  await claude.close();
  await admin.context().close();
  await client.context().close();
});

/* ---------- Basics ---------- */

test('health check reports the database and migrations are fine', async ({ request }) => {
  const res = await request.get('/health');
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ status: 'ok', db: 'ok', migrated: true });
  // The commit the running build came from, so a stale deploy is easy to spot.
  expect(body.version).toBe(execSync('git rev-parse --short=7 HEAD').toString().trim());
  expect(Date.parse(body.built)).not.toBeNaN();
});

test('deploys only go out from the production branch', () => {
  const guard = (env: Record<string, string>) =>
    spawnSync(process.execPath, ['scripts/deploy-guard.mjs'], { env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' });
  // A Cloudflare build of another branch must never replace the live site.
  const preview = guard({ WORKERS_CI: '1', WORKERS_CI_BRANCH: 'claude/some-feature', WORKERS_CI_COMMIT_SHA: 'abc1234' });
  expect(preview.status).toBe(1);
  expect(preview.stderr).toContain('not "main"');
  expect(guard({ WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: 'abc1234' }).status).toBe(0);
  expect(guard({ WORKERS_CI: '1', WORKERS_CI_BRANCH: 'claude/some-feature', ALLOW_ANY_DEPLOY: '1' }).status).toBe(0);
});

test('the public home page shows the offer and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  for (const id of ['#services', '#work', '#about', '#contact']) await expect(page.locator(id)).toBeVisible();
  await expect(page.locator('h1')).not.toBeEmpty();
  await expectNoSidewaysScroll(page);
});

const canvas = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test('the theme follows the device until a visitor picks Light or Dark', async ({ browser }) => {
  const ctx = await browser.newContext({ colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  const deviceDark = await canvas(page);

  await page.click('[data-theme-switch] button[value=light]');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const light = await canvas(page);
  expect(light).not.toBe(deviceDark);
  await expect(page.locator('[data-theme-switch] button[value=light]')).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/login');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light'); // remembered on other pages

  await page.goto('/');
  await page.click('[data-theme-switch] button[value=dark]');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await canvas(page)).toBe(deviceDark);

  await page.click('[data-theme-switch] button[value=system]');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await ctx.close();

  const lightDevice = await (await browser.newContext({ colorScheme: 'light' })).newPage();
  await lightDevice.goto('/');
  expect(await canvas(lightDevice)).toBe(light);
  await lightDevice.context().close();
});

test('the theme switch only returns to pages on this site', async ({ request }) => {
  const res = await request.post('/theme', { form: { theme: 'dark', next: 'https://example.com/' }, maxRedirects: 0 });
  expect(res.status()).toBe(303);
  expect(res.headers()['location']).toBe('/');
  expect(res.headers()['set-cookie']).toContain('theme=dark');
});

test('search engines get a title, structured data, robots.txt and a sitemap', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Software Developer/);
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', /\/$/);
  const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent()) ?? '{}');
  expect(ld['@type']).toBe('ProfessionalService');
  expect(ld.areaServed.length).toBeGreaterThan(0);

  const robots = await (await request.get('/robots.txt')).text();
  expect(robots).toContain('Disallow: /admin');
  expect(robots).toContain('/sitemap.xml');
  const sitemap = await request.get('/sitemap.xml');
  expect(sitemap.headers()['content-type']).toContain('xml');
  expect(await sitemap.text()).toContain('<loc>');

  // Private pages ask not to be indexed.
  await page.goto('/login');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
});

test('the contact form checks its fields and records the message', async ({ page }) => {
  await page.goto('/');
  const form = page.locator('#contact form');
  await form.locator('input[name=name]').fill('Pat Prospect');
  await form.locator('input[name=email]').fill('pat@prospect.test');
  await form.locator('textarea[name=message]').fill('Short');
  // Skip the browser's own minlength check to reach the server's.
  await form.evaluate((f) => f.setAttribute('novalidate', ''));
  await form.locator('button[type=submit]').click();
  await expect(alert(page)).toContainText('a little more');
  await expect(form.locator('input[name=email]')).toHaveValue('pat@prospect.test');

  await form.locator('textarea[name=message]').fill('I run a bakery and need help choosing an ordering system.');
  await form.locator('button[type=submit]').click();
  await expect(page.locator('[data-contact-sent]')).toBeVisible();
  const rows = sql<{ summary: string }>("SELECT summary FROM activity_log WHERE action = 'contact.message'");
  expect(rows).toHaveLength(1);
  expect(rows[0].summary).toContain('ordering system');
  // The full message is kept as a lead too, in case the email goes astray.
  expect(sql<{ email: string }>('select email from lead')).toEqual([{ email: 'pat@prospect.test' }]);

  // A bot that fills the hidden field is thanked but not recorded.
  await page.goto('/');
  await page.evaluate(() => {
    const f = document.querySelector<HTMLFormElement>('#contact form')!;
    (f.elements.namedItem('website') as HTMLInputElement).value = 'spam.example';
  });
  await form.locator('input[name=name]').fill('Bot');
  await form.locator('input[name=email]').fill('bot@spam.test');
  await form.locator('textarea[name=message]').fill('Buy cheap things at our site today.');
  await form.locator('button[type=submit]').click();
  await expect(page.locator('[data-contact-sent]')).toBeVisible();
  expect(sql("SELECT id FROM activity_log WHERE action = 'contact.message'")).toHaveLength(1);
  expect(sql('select id from lead')).toHaveLength(1);
});

test('the Services page lists offers to buy and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/services');
  await expect(page.locator('h1')).not.toBeEmpty();
  const offers = page.locator('[data-offer]');
  expect(await offers.count()).toBeGreaterThan(0);
  await expect(offers.first()).toContainText('$');
  await expectNoSidewaysScroll(page);
  // Each offer has an anchor that landing pages can link to.
  const slug = await offers.first().getAttribute('data-offer');
  await expect(page.locator(`#${slug} form[action="/buy/${slug}"]`)).toHaveCount(1);
  // Without Stripe set up (as in tests), Buy goes to the contact form instead.
  await offers.first().locator('button[type=submit]').click();
  await expect(page).toHaveURL(/\/#contact$/);
  expect((await page.request.post('/buy/no-such-offer', { maxRedirects: 0 })).status()).toBe(404);
  // A cancelled checkout says nothing was charged.
  await page.goto(`/services?cancelled=${slug}`);
  await expect(page.locator('main [role=status]')).toContainText('Nothing was charged');
});

test('privacy and terms pages are linked from every public page', async ({ page, request }) => {
  await page.goto('/');
  await page.locator('footer a[href="/privacy"]').click();
  await expect(page.locator('h1')).toHaveText('Privacy policy');
  await page.locator('footer a[href="/terms"]').click();
  await expect(page.locator('h1')).toHaveText('Terms of service');
  await expect(page.locator('#refunds')).toBeVisible();
  const sitemap = await (await request.get('/sitemap.xml')).text();
  for (const p of ['/services', '/privacy', '/terms']) expect(sitemap).toContain(`${p}</loc>`);
});

test('pages send security headers', async ({ request }) => {
  for (const path of ['/', '/login']) {
    const h = (await request.get(path)).headers();
    expect(h['x-frame-options'], path).toBe('DENY');
    expect(h['x-content-type-options'], path).toBe('nosniff');
    expect(h['content-security-policy'], path).toContain("frame-ancestors 'none'");
    expect(h['referrer-policy'], path).toBe('strict-origin-when-cross-origin');
  }
});

test('case study pages tell the story and end in booking a consultation', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  // The home page links each write-up to its case study.
  await page.goto('/');
  const link = page.locator('#work a[href^="/work/"]').first();
  const href = (await link.getAttribute('href'))!;
  await link.click();
  await expect(page).toHaveURL(href);
  await expect(page.locator('h1')).not.toBeEmpty();
  await expect(page).toHaveTitle(/·/);
  await expect(page.locator('#story h2').first()).toBeVisible();
  const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent()) ?? '{}');
  expect(ld['@type']).toBe('Article');
  // Every call to action goes to a page that exists.
  const ctas = page.locator('[data-consult-cta]');
  await expect(ctas.first()).toHaveText(/consultation/i);
  for (const target of await ctas.evaluateAll((els) => els.map((a) => a.getAttribute('href')!))) {
    expect((await request.get(target.split('#')[0] || '/')).status(), target).toBe(200);
  }
  await expectNoSidewaysScroll(page);

  // The list page shows it, it's in the sitemap, and unknown ones are 404.
  await page.goto('/work');
  await expect(page.locator(`[data-case-study][href="${href}"]`)).toBeVisible();
  await expectNoSidewaysScroll(page);
  expect(await (await request.get('/sitemap.xml')).text()).toContain(href);
  expect((await request.get('/work/no-such-case-study')).status()).toBe(404);
});

test('a fresh site sends visitors to first-time setup', async ({ page }) => {
  await page.goto('/login');
  await expect(page).toHaveURL(/\/setup$/);
});

test('setup creates the admin account and signs in', async () => {
  await admin.goto('/setup');
  await admin.fill('input[name=name]', ADMIN.name);
  await admin.fill('input[name=email]', ADMIN.email);
  await admin.fill('input[name=password]', ADMIN.password);
  await admin.fill('input[name=confirm]', ADMIN.password);
  await admin.click('button[type=submit]');
  await expect(admin).toHaveURL(/\/admin$/);
  await expect(admin.locator('h1')).toContainText('Hello');
});

test('setup is locked once an admin exists', async ({ page }) => {
  await page.goto('/setup');
  await expect(page).not.toHaveURL(/\/setup$/);
});

test('signed-out visitors are sent to sign in from protected pages', async ({ page, request }) => {
  for (const path of ['/admin', '/admin/clients', '/app', '/app/invoices']) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/login/);
  }
  const media = await request.get('/media/does-not-exist');
  expect(media.status()).toBe(404);
});

test('a wrong password is rejected and logged', async ({ page }) => {
  await signIn(page, { email: ADMIN.email, password: 'wrong-password-1' });
  await expect(alert(page)).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test('repeated failed sign-ins for one email are locked out for a while', async ({ page }) => {
  const who = { email: 'guesser-target@test.local', password: 'not-the-password' };
  for (let i = 0; i < 8; i++) {
    await signIn(page, who);
    await expect(alert(page)).not.toContainText('Too many');
  }
  await signIn(page, who);
  await expect(alert(page)).toContainText('Too many sign-in attempts');
  // Other accounts are unaffected.
  await signIn(page, { email: ADMIN.email, password: 'wrong-password-2' });
  await expect(alert(page)).not.toContainText('Too many');
});

/* ---------- Clients ---------- */

async function createClient(who: { name: string; email: string; password: string; company?: string }) {
  await admin.goto('/admin/clients?add=1');
  const dialog = admin.locator('#add-client');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[name=name]').fill(who.name);
  if (who.company) await dialog.locator('input[name=company]').fill(who.company);
  await dialog.locator('input[name=email]').fill(who.email);
  await dialog.locator('input[name=password]').fill(who.password);
  await dialog.locator('button:has-text("Create client account")').click();
  await admin.waitForLoadState();
  await expect(admin.locator('main')).toContainText(`${who.name} can now sign in`);
}

test('admin adds clients from the Add client pop-up', async () => {
  await createClient(CLIENT);
  await createClient(OTHER);
  ids.client = sql<{ id: string }>(`select id from user where email='${CLIENT.email}'`)[0].id;
  ids.other = sql<{ id: string }>(`select id from user where email='${OTHER.email}'`)[0].id;
});

test('a duplicate email keeps the pop-up open with an error', async () => {
  await admin.goto('/admin/clients?add=1');
  const dialog = admin.locator('#add-client');
  await dialog.locator('input[name=name]').fill('Duplicate');
  await dialog.locator('input[name=email]').fill(CLIENT.email);
  await dialog.locator('input[name=password]').fill('duplicate-pass-1');
  await dialog.locator('button:has-text("Create client account")').click();
  await expect(admin.locator('#add-client [role=alert]')).toBeVisible();
  await expect(admin.locator('#add-client input[name=name]')).toHaveValue('Duplicate');
});

test('admin edits a client and the change is logged', async () => {
  await admin.goto(`/admin/clients?edit=${ids.client}`);
  const dialog = admin.locator('#edit-client');
  await expect(dialog.locator('input[name=email]')).toHaveValue(CLIENT.email);
  await dialog.locator('input[name=company]').fill('Casey & Co');
  await dialog.locator('button:has-text("Save changes")').click();
  await expect(notice(admin)).toContainText('Saved changes');
  await admin.goto('/admin/activity?kind=client');
  await expect(admin.locator('main')).toContainText('company “Casey Co” → “Casey & Co”');
});

test('editing a client to an email already in use is refused', async () => {
  await admin.goto(`/admin/clients?edit=${ids.client}`);
  await admin.locator('#edit-client input[name=email]').fill(OTHER.email);
  await admin.locator('#edit-client button:has-text("Save changes")').click();
  await expect(admin.locator('#edit-client [role=alert]')).toContainText('already uses that email');
});

test('clients sign in to their own area and cannot open the admin area', async () => {
  await signIn(client, CLIENT);
  await expect(client).toHaveURL(/\/app$/);
  await expect(client.locator('header [data-theme-switch]')).toBeVisible();
  await client.goto('/admin');
  await expect(client).toHaveURL(/\/app$/);
});

/* ---------- Projects, tasks, comments ---------- */

test('admin creates a project with a rate and tasks', async () => {
  await admin.goto(`/admin/projects?client=${ids.client}`);
  await admin.selectOption('select[name=clientId]', ids.client);
  await admin.fill('input[name=name]', 'Website rebuild');
  await admin.locator('form:has(select[name=clientId]) button[type=submit]').click();
  await expect(admin).toHaveURL(/\/admin\/projects\/[^/?]+/);
  ids.project = new URL(admin.url()).pathname.split('/').pop()!;

  await admin.fill('#details input[name=hourlyRate]', '100');
  await admin.locator('#details button[type=submit]').first().click();
  await admin.waitForLoadState();

  for (const title of ['Design homepage', 'Build contact form']) {
    const form = admin.locator('form:has(input[name=intent][value=add-task])');
    await form.locator('input[name=title]').fill(title);
    await form.locator('button[type=submit]').click();
    await admin.waitForLoadState();
  }
  const tasks = sql<{ id: string; title: string }>(`select id, title from task where project_id='${ids.project}' order by position`);
  expect(tasks.map((t) => t.title)).toEqual(['Design homepage', 'Build contact form']);
  ids.task = tasks[0].id;
});

test('the client sees their project read-only; other clients get 404', async ({ browser }) => {
  await client.goto('/app/projects');
  await expect(client.locator('main')).toContainText('Website rebuild');
  await client.goto(`/app/projects/${ids.project}`);
  await expect(client.locator('main')).toContainText('Design homepage');
  await expect(client.locator('main form:has(input[value=add-task])')).toHaveCount(0);

  const other = await (await browser.newContext()).newPage();
  await signIn(other, OTHER);
  const res = await other.goto(`/app/projects/${ids.project}`);
  expect(res?.status()).toBe(404);
  const taskRes = await other.goto(`/app/tasks/${ids.task}`);
  expect(taskRes?.status()).toBe(404);
  await other.context().close();
});

test('admin and client can comment on a task', async () => {
  await admin.goto(`/admin/tasks/${ids.task}`);
  await admin.fill('#comments textarea', 'Which colours do you prefer?');
  await admin.click('#comments button:has-text("Post comment")');
  await admin.waitForLoadState();

  await client.goto(`/app/tasks/${ids.task}`);
  await expect(client.locator('#comments')).toContainText('Which colours do you prefer?');
  await client.fill('#comments textarea', 'Greens, please.');
  await client.click('#comments button:has-text("Post comment")');
  await client.waitForLoadState();
  await expect(client.locator('#comments')).toContainText('Greens, please.');
});

test('task status changes show for the client', async () => {
  await admin.goto(`/admin/projects/${ids.project}`);
  await Promise.all([admin.waitForURL(/#task-/), admin.selectOption(`#status-${ids.task}`, 'done')]);
  await client.goto(`/app/projects/${ids.project}`);
  await expect(client.locator('main')).toContainText('1 of 2 tasks done');
});

/* ---------- Milestones, calendar, private notes ---------- */

/** A YYYY-MM-DD date `days` from today (UTC is close enough for these checks). */
const dayFromToday = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test('admin adds milestones to a project and a task; the client sees only shared ones', async () => {
  await admin.goto(`/admin/projects/${ids.project}`);
  const add = admin.locator('#milestones form:has(input[name=intent][value=add-milestone])');
  await add.locator('input[name=title]').fill('Design sign-off');
  await add.locator('input[name=date]').fill(dayFromToday(5));
  await add.locator('select[name=target]').selectOption(`task:${ids.task}`);
  await add.locator('button[type=submit]').click();
  await expect(admin.locator('#milestones [role=status]')).toContainText('Added “Design sign-off”');

  // A private one, already overdue.
  await add.locator('input[name=title]').fill('Internal review');
  await add.locator('input[name=date]').fill(dayFromToday(-3));
  await add.locator('input[name=shared]').uncheck();
  await add.locator('button[type=submit]').click();
  await admin.waitForLoadState();
  await expect(admin.locator('[data-milestone="Internal review"]')).toContainText('overdue');

  const rows = sql<{ title: string; task_id: string | null; shared_with_client: number }>(`select title, task_id, shared_with_client from milestone where project_id='${ids.project}' order by date`);
  expect(rows).toEqual([
    { title: 'Internal review', task_id: null, shared_with_client: 0 },
    { title: 'Design sign-off', task_id: ids.task, shared_with_client: 1 },
  ]);

  // The task page lists its own milestone.
  await admin.goto(`/admin/tasks/${ids.task}`);
  await expect(admin.locator('#milestones')).toContainText('Design sign-off');
  await expect(admin.locator('#milestones')).not.toContainText('Internal review');

  await client.goto(`/app/projects/${ids.project}`);
  const shown = client.locator('[data-milestones]');
  await expect(shown).toContainText('Design sign-off');
  await expect(shown).not.toContainText('Internal review');
});

test('the calendar shows milestones, overdue items and lets the admin mark them done', async () => {
  await admin.goto('/admin/calendar');
  await expect(admin.locator('[data-overdue]')).toContainText('Internal review');

  // Add one from the calendar pop-up.
  await admin.locator('main a:has-text("Add milestone")').first().click();
  const dialog = admin.locator('#add-milestone');
  await expect(dialog).toBeVisible();
  await dialog.locator('input[name=title]').fill('Launch');
  await dialog.locator('input[name=date]').fill(dayFromToday(1));
  await dialog.locator('select[name=target]').selectOption(`project:${ids.project}`);
  await dialog.locator('button:has-text("Add milestone")').click();
  await expect(admin.locator('main [role=status]').first()).toContainText('Added “Launch”');

  // It shows on the right month, in the agenda.
  await admin.goto(`/admin/calendar?month=${dayFromToday(1).slice(0, 7)}`);
  await expect(admin.locator('[data-agenda]')).toContainText('Launch');

  // Mark the overdue one done: it leaves the overdue list.
  await admin.goto(`/admin/projects/${ids.project}`);
  await admin.locator('[data-milestone="Internal review"] button[aria-label^="Mark"]').click();
  await admin.waitForLoadState();
  expect(sql<{ completed_at: number | null }>("select completed_at from milestone where title='Internal review'")[0].completed_at).not.toBeNull();
  await admin.goto('/admin/calendar');
  await expect(admin.locator('[data-overdue]')).toHaveCount(0);

  // Edit, then delete.
  await admin.goto(`/admin/projects/${ids.project}`);
  const item = admin.locator('[data-milestone="Launch"]');
  await item.locator('summary:has-text("Edit")').click();
  await item.locator('input[name=title]').fill('Launch day');
  await item.locator('button:has-text("Save")').click();
  await expect(admin.locator('[data-milestone="Launch day"]')).toBeVisible();
  const renamed = admin.locator('[data-milestone="Launch day"]');
  await renamed.locator('summary:has-text("Edit")').click();
  await renamed.locator('button:has-text("Delete")').click();
  await expect(admin.locator('#milestones [role=status]')).toContainText('Deleted');
  expect(sql("select id from milestone where title like 'Launch%'")).toHaveLength(0);

  // The admin home lists what's coming up.
  await admin.goto('/admin');
  await expect(admin.locator('[data-upcoming]')).toContainText('Design sign-off');
});

test('private client notes are kept for admins only', async () => {
  await admin.goto(`/admin/clients?notes=${ids.client}`);
  const dialog = admin.locator('#client-notes');
  await expect(dialog).toBeVisible();
  await dialog.locator('textarea[name=body]').first().fill('Prefers calls on Tuesday mornings.');
  await dialog.locator('button:has-text("Save note")').click();
  await expect(admin.locator('#client-notes [role=status]')).toContainText('Note saved');
  await expect(admin.locator('#client-notes [data-notes]')).toContainText('Tuesday mornings');
  await expect(admin.locator(`#client-${ids.client}`)).toContainText('Notes (1)');

  // Edit it.
  const note = admin.locator('#client-notes [data-notes] li').first();
  await note.locator('summary').click();
  await note.locator('textarea[name=body]').fill('Prefers calls on Tuesday afternoons.');
  await note.locator('button:has-text("Save")').click();
  await expect(admin.locator('#client-notes [data-notes]')).toContainText('Tuesday afternoons');

  // The project page links to them.
  await admin.goto(`/admin/projects/${ids.project}`);
  await expect(admin.locator('main a:has-text("Private notes (1)")')).toBeVisible();

  // The client never sees them.
  for (const path of ['/app', `/app/projects/${ids.project}`, `/app/tasks/${ids.task}`]) {
    await client.goto(path);
    await expect(client.locator('body')).not.toContainText('Tuesday');
  }
  const res = await client.goto(`/admin/clients?notes=${ids.client}`);
  await expect(client).toHaveURL(/\/app$/);
  expect(res?.status()).toBe(200);

  // Delete it.
  await admin.goto(`/admin/clients?notes=${ids.client}`);
  const n = admin.locator('#client-notes [data-notes] li').first();
  await n.locator('summary').click();
  await n.locator('button:has-text("Delete")').click();
  await expect(admin.locator('#client-notes [role=status]')).toContainText('Note deleted');
  expect(sql('select id from client_note')).toHaveLength(0);
});

/* ---------- Time, invoices, payments ---------- */

test('admin logs time and a cost on a task', async () => {
  await admin.goto(`/admin/tasks/${ids.task}`);
  const time = admin.locator('form:has(input[name=intent][value=add-time])');
  await time.locator('input[name=hours]').fill('1:30');
  await time.locator('button[type=submit]').click();
  await admin.waitForLoadState();
  await admin.locator('summary:has-text("Add a cost")').click();
  const cost = admin.locator('form:has(input[name=intent][value=add-cost])');
  await cost.locator('input[name=amount]').fill('20');
  await cost.locator('input[name=description]').fill('Stock photo');
  await cost.locator('button[type=submit]').click();
  await admin.waitForLoadState();
  const entries = sql<{ amount_cents: number }>(`select amount_cents from work_entry where task_id='${ids.task}' order by amount_cents`);
  expect(entries.map((e) => e.amount_cents)).toEqual([2000, 15000]); // $20 cost, 1.5 h x $100
});

test('a draft invoice pulls in unbilled work and is hidden from the client', async () => {
  await admin.goto(`/admin/invoices?project=${ids.project}`);
  await admin.selectOption('select[name=projectId]', ids.project);
  await admin.locator('form:has(select[name=projectId]) button[type=submit]').click();
  await expect(admin).toHaveURL(/\/admin\/invoices\/[^/?]+\?created=2/);
  ids.invoice = new URL(admin.url()).pathname.split('/').pop()!;
  const inv = sql<{ total_cents: number; status: string }>(`select total_cents, status from invoice where id='${ids.invoice}'`)[0];
  expect(inv).toEqual({ total_cents: 17000, status: 'draft' });

  const res = await client.goto(`/app/invoices/${ids.invoice}`);
  expect(res?.status()).toBe(404);
});

test('work on an invoice is never billed twice', async () => {
  const unbilled = sql<{ n: number }>(`select count(*) n from work_entry where task_id='${ids.task}' and invoice_id is null`)[0].n;
  expect(unbilled).toBe(0);
  await admin.goto(`/admin/tasks/${ids.task}`);
  await expect(admin.locator('main')).toContainText('On draft invoice');
});

test('sending numbers the invoice and the client can see it', async () => {
  await admin.goto(`/admin/invoices/${ids.invoice}`);
  await admin.click('button:has-text("Send to client")');
  await expect(notice(admin)).toContainText('Invoice sent');
  const inv = sql<{ number: number; status: string }>(`select number, status from invoice where id='${ids.invoice}'`)[0];
  expect(inv).toEqual({ number: 1001, status: 'sent' });
  await expect(admin.locator('input[readonly]')).toHaveValue(new RegExp(`/app/invoices/${ids.invoice}$`));

  await client.goto('/app/invoices');
  await expect(client.locator('main')).toContainText('INV-1001');
  await client.goto(`/app/invoices/${ids.invoice}`);
  await expect(client.locator('main')).toContainText('$170.00');
});

test('the invoice history records each step, including the client viewing it', async () => {
  await admin.goto(`/admin/invoices/${ids.invoice}`);
  const history = admin.locator('#history');
  await expect(history).toContainText('Created a draft invoice');
  await expect(history).toContainText('Sent INV-1001 ($170.00)');
  await expect(history).toContainText('Viewed INV-1001');
});

test('Stripe webhook rejects bad signatures and marks the invoice paid once', async ({ request }) => {
  const body = JSON.stringify({
    id: 'evt_test',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test', status: 'complete', payment_status: 'paid', amount_total: 17000, currency: 'usd', payment_intent: 'pi_test', metadata: { invoice_id: ids.invoice } } },
  });
  const post = (signature: string) => request.post('/api/stripe/webhook', { data: body, headers: { 'content-type': 'application/json', 'stripe-signature': signature } });

  expect((await post(stripeSignature(body, 'whsec_wrong'))).status()).toBe(400);
  expect((await post(stripeSignature(body, undefined, Math.floor(Date.now() / 1000) - 3600))).status()).toBe(400);
  expect((await post(stripeSignature(body))).status()).toBe(200);
  expect((await post(stripeSignature(body))).status()).toBe(200); // retries are harmless

  const inv = sql<{ status: string; paid_via: string }>(`select status, paid_via from invoice where id='${ids.invoice}'`)[0];
  expect(inv).toEqual({ status: 'paid', paid_via: 'stripe' });
  const paidLogs = sql<{ n: number }>(`select count(*) n from activity_log where action='invoice.paid' and subject_id='${ids.invoice}'`)[0].n;
  expect(paidLogs).toBe(1);
});

test('a Services page purchase is recorded once and shows up in Leads', async ({ request }) => {
  const body = JSON.stringify({
    id: 'evt_offer',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_offer', status: 'complete', payment_status: 'paid', amount_total: 15000, currency: 'usd', payment_intent: 'pi_offer', metadata: { offer: 'consult' }, customer_details: { name: 'Bea Buyer', email: 'bea@buyer.test' } } },
  });
  const post = () => request.post('/api/stripe/webhook', { data: body, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(body) } });
  expect((await post()).status()).toBe(200);
  expect((await post()).status()).toBe(200); // retries are harmless
  expect(sql('select customer_email, amount_cents, offer_slug from purchase')).toEqual([{ customer_email: 'bea@buyer.test', amount_cents: 15000, offer_slug: 'consult' }]);
  expect(sql("select id from activity_log where action='purchase.paid'")).toHaveLength(1);

  // The admin home points at new leads; the Leads page lists the purchase and the contact message.
  await admin.goto('/admin');
  await expect(admin.locator('[data-new-leads]')).toContainText('2 new leads');
  await admin.goto('/admin/leads');
  const bought = admin.locator('[data-purchase="consult"]');
  await expect(bought).toContainText('Bea Buyer');
  await expect(bought).toContainText('$150.00');
  await expect(admin.locator('[data-lead]')).toContainText('ordering system');
  await bought.locator('button:has-text("Mark handled")').click();
  await expect(admin.locator('[data-purchase="consult"] button:has-text("Mark as new")')).toBeVisible();
  expect(sql<{ n: number }>('select count(*) n from purchase where handled_at is not null')[0].n).toBe(1);
  await admin.goto('/admin');
  await expect(admin.locator('[data-new-leads]')).toContainText('1 new lead');

  // The thank-you page without a real Stripe session still says something sensible.
  await admin.goto('/thanks');
  await expect(admin.locator('h1')).toContainText('Thank you');
});

test('voiding an invoice releases its work for a new invoice', async () => {
  // Undo the payment, then void.
  await admin.goto(`/admin/invoices/${ids.invoice}`);
  await admin.click('button:has-text("Undo: mark as unpaid")');
  await admin.waitForLoadState();
  await admin.locator('summary:has-text("Void this invoice")').click();
  await admin.check('input[name=confirm]');
  await admin.click('button:has-text("Void invoice")');
  await expect(notice(admin)).toContainText('voided');
  const unbilled = sql<{ n: number }>(`select count(*) n from work_entry where task_id='${ids.task}' and invoice_id is null`)[0].n;
  expect(unbilled).toBe(2);
});

test('marking a sent invoice paid by hand works', async () => {
  await admin.goto(`/admin/invoices?project=${ids.project}`);
  await admin.selectOption('select[name=projectId]', ids.project);
  await admin.locator('form:has(select[name=projectId]) button[type=submit]').click();
  await admin.waitForURL(/created=/);
  await admin.click('button:has-text("Send to client")');
  await admin.waitForLoadState();
  await admin.click('button:has-text("Mark as paid")');
  await expect(notice(admin)).toContainText('Marked as paid');
  const latest = sql<{ number: number; status: string; paid_via: string }>(`select number, status, paid_via from invoice order by created_at desc limit 1`)[0];
  expect(latest).toEqual({ number: 1002, status: 'paid', paid_via: 'manual' });
});

test('the invoices screen totals what was invoiced and collected', async () => {
  await admin.goto('/admin/invoices?period=today');
  const main = admin.locator('main');
  // INV-1001 was voided, so only INV-1002 ($170, marked paid today) counts.
  await expect(main.locator('p:text-is("Collected") + p')).toHaveText('$170.00');
  await expect(main.locator('p:text-is("Invoiced") + p')).toHaveText('$170.00');
  await expect(main.locator('#payments-title + *')).toContainText(CLIENT.name);
  await expect(main.locator('#payments-title + *')).toContainText('+$170.00');
});

/* ---------- Activity log, status, layout ---------- */

test('the activity log lists actions with filters', async () => {
  await admin.goto('/admin/activity');
  const main = admin.locator('main');
  for (const text of ['Created project “Website rebuild”', 'Logged 1.5 h', 'Commented on “Design homepage”', 'paid online', 'Signed in', 'Failed sign-in attempt', 'Message from Pat Prospect', 'Added milestone “Design sign-off”', 'Added a private note about']) {
    await expect(main, text).toContainText(text);
  }
  await admin.goto('/admin/activity?kind=invoice');
  await expect(main).not.toContainText('Signed in');
});

test('the admin Status page shows the core checks passing', async () => {
  await admin.goto('/admin/status');
  const main = admin.locator('main');
  await expect(main.locator('[data-check="database"]')).toHaveAttribute('data-state', 'ok');
  await expect(main.locator('[data-check="migrations"]')).toHaveAttribute('data-state', 'ok');
  await expect(main.locator('[data-check="auth"]')).toHaveAttribute('data-state', 'ok');
  await expect(main.locator('[data-check="version"]')).toContainText(execSync('git rev-parse --short=7 HEAD').toString().trim());
  const json = await admin.request.get('/admin/status.json');
  expect(json.status()).toBe(200);
  expect((await json.json()).checks.length).toBeGreaterThan(3);
});

/* ---------- AI assistant (with a fake Claude API, see tests/mock-claude.ts) ---------- */

test('the AI assistant proposes a plan, checks its own count, and changes nothing until Apply', async () => {
  const tasks = sql<{ id: string; title: string; status: string }>(`select id, title, status from task where project_id='${ids.project}' order by position`);
  const target = tasks.find((t) => t.title === 'Build contact form')!;
  ids.aiTask = target.id;
  ids.aiTaskStatus = target.status;
  claude.requests.length = 0;
  claude.queue.push(
    call({ name: 'list_projects', input: {} }),
    // Bad output on purpose: a missing field and a made-up id. Both go back to Claude as errors.
    call(
      { name: 'create_task', input: { projectId: ids.project } },
      { name: 'update_task', input: { taskId: 'made-up-id', status: 'done' } },
    ),
    call(
      { name: 'create_task', input: { projectId: ids.project, title: 'Write launch email' } },
      { name: 'update_task', input: { taskId: target.id, status: 'done' } },
    ),
    // Declares the wrong count, so the portal rejects it and discards the staged changes.
    call({ name: 'submit_plan', input: { summary: 'Add a task and finish another', creates: 2, updates: 1, deletes: 0 } }),
    call(
      { name: 'create_task', input: { projectId: ids.project, title: 'Write launch email' } },
      { name: 'update_task', input: { taskId: target.id, status: 'done' } },
    ),
    call({ name: 'submit_plan', input: { summary: 'Add a launch email task and finish the contact form', creates: 1, updates: 1, deletes: 0 } }),
    say('Plan 1 adds “Write launch email” and marks “Build contact form” done. Press Apply when you’re happy.'),
  );

  await admin.goto('/admin');
  await admin.click('[data-assistant-link]');
  await expect(admin).toHaveURL(/\/admin\/assistant/);
  await admin.fill('textarea[name=message]', 'Add a task "Write launch email" to the website project and mark the contact form task done');
  await admin.click('[data-send]');
  await expect(admin).toHaveURL(/\?c=/);
  ids.aiChat = new URL(admin.url()).searchParams.get('c')!;

  // What the portal sent to Claude.
  const [first] = claude.requests;
  expect(first.model).toBe('claude-opus-5-5');
  expect(first.cache_control).toEqual({ type: 'ephemeral' });
  expect(first.tools.map((t: { name: string }) => t.name)).toContain('submit_plan');
  expect(first.messages[0].content[0].text).toMatch(/^<portal>Today is \d{4}-\d{2}-\d{2}/);
  expect(toolResults(claude.requests[1])[0].content).toContain('Website rebuild');
  const errors = toolResults(claude.requests[2]);
  expect(errors.every((r) => r.is_error)).toBe(true);
  expect(errors[0].content).toContain('input.title is required');
  expect(errors[1].content).toContain('No task with id made-up-id');
  const rejected = toolResults(claude.requests[4])[0];
  expect(rejected.is_error).toBe(true);
  expect(rejected.content).toContain('You declared 2 creates');
  expect(claude.requests).toHaveLength(7);

  // The plan waits for the admin; nothing has changed yet.
  const plan = admin.locator('[data-plan="1"]');
  await expect(plan).toHaveAttribute('data-plan-status', 'pending');
  await expect(plan.locator('[data-change]')).toHaveCount(2);
  await expect(plan).toContainText('Write launch email');
  await expect(plan).toContainText('1 to create, 1 to change, 0 to delete');
  await expect(admin.locator('[data-call-error]')).toHaveCount(3);
  await expect(admin.locator('[data-claude]').last()).toContainText('Press Apply');
  await expect(admin.locator('[data-spent]')).toContainText('Spent this month: $0.0');
  // Every Claude call is recorded with its cost: 7 calls of 1,000 new + 2,000 cached input and 100 output tokens.
  expect(sql<{ n: number; micros: number }>('select count(*) as n, sum(cost_micros) as micros from ai_spend')[0]).toEqual({ n: 7, micros: 7 * (1000 * 4 + 100 * 20 + 2000 * 0.2) });
  await expect(admin.locator('[data-spent-total]')).toContainText('All time: $0.045');
  await expect(admin.locator('[data-chat-cost]').first()).toContainText('$0.045');
  expect(sql(`select id from task where title='Write launch email'`)).toHaveLength(0);
  expect(sql<{ status: string }>(`select status from task where id='${target.id}'`)[0].status).toBe(target.status);

  await plan.locator('[data-apply]').click();
  await expect(notice(admin)).toContainText('Plan 1 applied: 2 changes, 2 rows written, as expected');
  await expect(admin.locator('[data-plan="1"]')).toHaveAttribute('data-plan-status', 'applied');
  expect(sql(`select id from task where title='Write launch email' and project_id='${ids.project}'`)).toHaveLength(1);
  expect(sql<{ status: string }>(`select status from task where id='${target.id}'`)[0].status).toBe('done');
  const log = sql<{ action: string; summary: string }>("select action, summary from activity_log where summary like '%AI plan 1%' order by created_at");
  expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['ai.plan_applied', 'task.created', 'task.updated']));
});

test('an applied AI plan can be undone', async () => {
  await admin.locator('[data-plan="1"] [data-undo]').click();
  await expect(notice(admin)).toContainText('Plan 1 undone. 2 rows restored');
  await expect(admin.locator('[data-plan="1"]')).toHaveAttribute('data-plan-status', 'undone');
  expect(sql(`select id from task where title='Write launch email'`)).toHaveLength(0);
  expect(sql<{ status: string }>(`select status from task where id='${ids.aiTask}'`)[0].status).toBe(ids.aiTaskStatus);
});

test('an AI plan is refused if its rows changed after it was made', async () => {
  claude.requests.length = 0;
  claude.queue.push(
    call({ name: 'update_task', input: { taskId: ids.aiTask, title: 'Build the contact form' } }),
    call({ name: 'submit_plan', input: { summary: 'Rename the contact form task', creates: 0, updates: 1, deletes: 0 } }),
    say('Plan 2 renames the task.'),
  );
  await admin.fill('textarea[name=message]', 'Rename the contact form task to "Build the contact form"');
  await admin.click('[data-send]');
  await expect(admin.locator('[data-plan="2"]')).toHaveAttribute('data-plan-status', 'pending');
  // Claude was told what happened to plan 1.
  expect(claude.requests[0].messages.at(-1).content[0].text).toContain('Plan 1 ("Add a launch email task and finish the contact form") is now undone.');

  // Someone edits the task by hand before the plan is applied.
  sql(`update task set updated_at = updated_at + 1000 where id='${ids.aiTask}'`);
  await admin.locator('[data-plan="2"] [data-apply]').click();
  await expect(alert(admin)).toContainText('was changed after the plan was made');
  await expect(admin.locator('[data-plan="2"]')).toHaveAttribute('data-plan-status', 'failed');
  expect(sql<{ title: string }>(`select title from task where id='${ids.aiTask}'`)[0].title).toBe('Build contact form');
});

test('clients cannot open the AI assistant', async () => {
  await client.goto('/admin/assistant');
  await expect(client).not.toHaveURL(/\/admin\/assistant/);
});

/* ---------- Safe deletion and archiving ---------- */

/** Creates a project for a client through the admin screen and adds tasks; returns its id. */
async function newProject(clientId: string, name: string, tasks: string[] = []) {
  await admin.goto('/admin/projects');
  await admin.selectOption('select[name=clientId]', clientId);
  await admin.fill('#new-project input[name=name]', name);
  await admin.locator('form:has(select[name=clientId]) button[type=submit]').click();
  await expect(admin).toHaveURL(/\/admin\/projects\/[^/?]+/);
  const id = new URL(admin.url()).pathname.split('/').pop()!;
  for (const title of tasks) {
    const form = admin.locator('form:has(input[name=intent][value=add-task])');
    await form.locator('input[name=title]').fill(title);
    await form.locator('button[type=submit]').click();
    await admin.waitForLoadState();
  }
  return id;
}

test('deleting a project moves its unfinished tasks to another project first', async () => {
  const old = await newProject(ids.client, 'Old landing page', ['Still to do', 'Already done']);
  const dest = await newProject(ids.other, 'New landing page');
  sql(`update task set status='done', completed_at=0 where project_id='${old}' and title='Already done'`);

  await admin.goto(`/admin/projects/${old}`);
  await admin.locator('summary:has-text("Delete this project")').click();
  const form = admin.locator('[data-delete-project]');
  await expect(form).toContainText('Move unfinished tasks to');
  await form.locator('select[name=moveTo]').selectOption(dest);
  await form.locator('input[name=confirm]').fill('Old landing page');
  await form.locator('button:has-text("Move tasks and delete")').click();

  await expect(admin).toHaveURL(new RegExp(`/admin/projects/${dest}\\?notice=tasks-moved`));
  await expect(notice(admin)).toContainText('were moved here');
  expect(sql(`select id from project where id='${old}'`)).toHaveLength(0);
  expect(sql<{ title: string }>(`select title from task where project_id='${dest}'`).map((t) => t.title)).toEqual(['Still to do']);
  expect(sql(`select id from task where title='Already done'`)).toHaveLength(0);
  await admin.goto('/admin/activity');
  await expect(admin.locator('main')).toContainText('moved 1 unfinished task to “New landing page”');
  ids.newLanding = dest;
});

test('a project with invoices cannot be deleted, only archived, and archived projects are tucked away', async () => {
  await admin.goto(`/admin/projects/${ids.project}`);
  await admin.locator('summary:has-text("Delete this project")').click();
  await expect(admin.locator('main')).toContainText('This project has invoices, so it can\'t be deleted');
  await expect(admin.locator('[data-delete-project]')).toHaveCount(0);

  sql(`update project set status='archived' where id='${ids.newLanding}'`);
  await admin.goto('/admin/projects');
  await expect(admin.locator('main')).not.toContainText('New landing page');
  await admin.click('a:has-text("Show archived (1)")');
  await expect(admin.locator('main')).toContainText('New landing page');
  sql(`update project set status='active' where id='${ids.newLanding}'`);
});

test('paid and void invoices can be archived: hidden from lists, still searchable and counted', async () => {
  // INV-1001 was voided earlier.
  await admin.goto(`/admin/invoices/${ids.invoice}`);
  await admin.click('button:has-text("Archive")');
  await expect(notice(admin)).toContainText('Archived');
  await expect(admin.locator('[data-archived-note]')).toBeVisible();

  await admin.goto('/admin/invoices');
  const list = admin.locator('main section:has(a[href^="/admin/invoices/"]) ul').last();
  await expect(list).not.toContainText('INV-1001');
  await expect(list).toContainText('INV-1002');
  await admin.goto('/admin/invoices?status=archived');
  await expect(admin.locator('main')).toContainText('INV-1001');
  await admin.goto('/admin/invoices?q=1001');
  await expect(admin.locator('main')).toContainText('INV-1001');
  await expect(admin.locator('main')).toContainText('archived ones included');

  // The client no longer sees it listed, but the link still works.
  await client.goto('/app/invoices');
  await expect(client.locator('main')).not.toContainText('INV-1001');
  await expect(client.locator('main')).toContainText('INV-1002');
  expect((await client.goto(`/app/invoices/${ids.invoice}`))?.status()).toBe(200);

  await admin.goto(`/admin/invoices/${ids.invoice}`);
  await admin.click('button:has-text("Unarchive")');
  await expect(notice(admin)).toContainText('Back in the invoice lists');
  expect(sql<{ a: number | null }>(`select archived_at a from invoice where id='${ids.invoice}'`)[0].a).toBeNull();
});

test('old paid and void invoices can be archived in one go', async () => {
  sql(`update invoice set issue_date='2020-01-15' where number=1002`);
  await admin.goto('/admin/invoices');
  const bulk = admin.locator('[data-archive-old]');
  await expect(bulk).toContainText('1 paid or void invoice is older than 6 months');
  await bulk.locator('button').click();
  await expect(notice(admin)).toContainText('Archived 1 invoice');
  expect(sql<{ n: number }>(`select count(*) n from invoice where number=1002 and archived_at is not null`)[0].n).toBe(1);
  // Money totals still count archived invoices.
  await admin.goto('/admin/invoices?period=all');
  await expect(admin.locator('main p:text-is("Collected") + p')).toHaveText('$170.00');
  sql(`update invoice set issue_date=date('now'), archived_at=null where number=1002`);
});

const REMOVABLE = { name: 'Robin Removable', email: 'robin@test.local', password: 'robin-password-1' };
const ARCHIVABLE = { name: 'Sam Archived', email: 'sam@test.local', password: 'sam-password-1' };

test('a client without invoices is deleted after their projects move to another client', async () => {
  await createClient(REMOVABLE);
  const robin = sql<{ id: string }>(`select id from user where email='${REMOVABLE.email}'`)[0].id;
  const project = await newProject(robin, 'Robin brochure', ['Write copy']);

  await admin.goto('/admin/clients');
  await admin.locator(`#client-${robin} a:has-text("Remove")`).click();
  await expect(admin).toHaveURL(new RegExp(`/admin/clients/${robin}/remove`));
  await expectNoSidewaysScroll(admin);
  const form = admin.locator('[data-remove-client]');
  await form.locator('select[name=moveTo]').selectOption(ids.other);
  await form.locator('input[name=confirm]').fill('wrong name');
  await form.locator('button:has-text("Delete client")').click();
  await expect(alert(admin)).toContainText('Type the client’s name');

  await form.locator('select[name=moveTo]').selectOption(ids.other);
  await form.locator('input[name=confirm]').fill(REMOVABLE.name);
  await form.locator('button:has-text("Delete client")').click();
  await expect(admin).toHaveURL(/\/admin\/clients\?removed=deleted/);
  await expect(notice(admin)).toContainText(`${REMOVABLE.name} was deleted`);
  expect(sql(`select id from user where id='${robin}'`)).toHaveLength(0);
  expect(sql<{ client_id: string }>(`select client_id from project where id='${project}'`)[0].client_id).toBe(ids.other);
});

test('a client with invoices is archived instead: sign-in off, hidden, restorable', async ({ browser }) => {
  await createClient(ARCHIVABLE);
  const sam = sql<{ id: string }>(`select id from user where email='${ARCHIVABLE.email}'`)[0].id;
  const project = await newProject(sam, 'Sam shop', ['Set up products']);
  // A one-off invoice for Sam.
  await admin.goto('/admin/invoices');
  await admin.selectOption('#new-invoice select[name=clientId]', sam);
  await admin.locator('#new-invoice button[type=submit]').click();
  await admin.waitForURL(/created=/);
  // A project with an invoice stays with the client.
  const kept = await newProject(sam, 'Sam retainer');
  sql(`update invoice set project_id='${kept}' where client_id='${sam}'`);

  await admin.goto(`/admin/clients/${sam}/remove`);
  const form = admin.locator('[data-remove-client]');
  await expect(form).toContainText('Archive this client');
  await expect(form.locator('button:has-text("Delete client")')).toHaveCount(0);
  await expect(admin.locator('main')).toContainText('stays with Sam Archived');
  await form.locator('select[name=moveTo]').selectOption(ids.other);
  await form.locator('button:has-text("Archive Sam Archived")').click();
  await expect(notice(admin)).toContainText('is archived');

  const row = sql<{ banned: number; archived_at: number | null }>(`select banned, archived_at from user where id='${sam}'`)[0];
  expect(row.banned).toBe(1);
  expect(row.archived_at).not.toBeNull();
  expect(sql<{ client_id: string }>(`select client_id from project where id='${project}'`)[0].client_id).toBe(ids.other);
  expect(sql<{ client_id: string; status: string }>(`select client_id, status from project where id='${kept}'`)[0]).toEqual({ client_id: sam, status: 'archived' });
  expect(sql(`select id from invoice where client_id='${sam}'`)).toHaveLength(1);

  await expect(admin.locator(`#client-${sam}`)).toHaveCount(0);
  await admin.click('a:has-text("Archived (1)")');
  await expect(admin.locator(`#client-${sam}`)).toContainText('Archived');

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ARCHIVABLE);
  await expect(page).toHaveURL(/\/login/);

  await admin.locator(`#client-${sam} button:has-text("Restore")`).click();
  await expect(notice(admin)).toContainText('restored');
  await signIn(page, ARCHIVABLE);
  await expect(page).toHaveURL(/\/app$/);
  await page.context().close();
});

test('main screens fit a 375px phone without sideways scrolling', async () => {
  for (const path of ['/app', '/app/projects', `/app/projects/${ids.project}`, `/app/tasks/${ids.task}`, '/app/invoices', `/app/invoices/${ids.invoice}`]) {
    await client.goto(path);
    await expectNoSidewaysScroll(client);
  }
  await admin.setViewportSize({ width: 375, height: 812 });
  for (const path of ['/admin', '/admin/calendar', `/admin/clients?notes=${ids.client}`, '/admin/clients', '/admin/projects', `/admin/projects/${ids.project}`, `/admin/tasks/${ids.task}`, '/admin/invoices', `/admin/invoices/${ids.invoice}`, '/admin/activity', '/admin/status', '/admin/leads', '/admin/assistant', `/admin/assistant?c=${ids.aiChat}`]) {
    await admin.goto(path);
    await expectNoSidewaysScroll(admin);
  }
});

/* ---------- Going live (keep this last: it deletes everything) ---------- */

test('Start fresh clears all test data but keeps the admin', async () => {
  await admin.goto('/admin/start-fresh');
  await expectNoSidewaysScroll(admin);
  await expect(admin.locator('[data-reset-preview]')).toContainText('Client accounts');
  await admin.fill('input[name=confirm]', 'nope');
  await admin.click('button:has-text("Delete test data")');
  await expect(alert(admin)).toContainText('START FRESH');
  expect(sql('select id from invoice').length).toBeGreaterThan(0);

  await admin.fill('input[name=confirm]', 'start fresh');
  await admin.click('button:has-text("Delete test data")');
  await expect(admin.locator('main [role=status]')).toContainText('All test data is gone');
  for (const table of ['invoice', 'invoice_line', 'work_entry', 'project', 'task', 'task_comment', 'milestone', 'client_note', 'lead', 'purchase', 'ai_conversation', 'ai_message', 'ai_plan']) {
    expect(sql(`select count(*) as n from ${table}`)[0], table).toEqual({ n: 0 });
  }
  expect(sql<{ role: string }>('select role from user').map((u) => u.role)).toEqual(['admin']);
  expect(sql<{ action: string }>('select action from activity_log').map((r) => r.action)).toEqual(['site.reset']);
  // What the assistant cost is a real bill, so its record survives.
  expect(sql<{ n: number }>('select count(*) as n from ai_spend')[0].n).toBeGreaterThan(0);

  // The admin is still signed in; the test client can't sign in any more.
  await admin.goto('/admin');
  await expect(admin).toHaveURL(/\/admin$/);
  await client.goto('/app');
  await expect(client).toHaveURL(/\/login/);
});
