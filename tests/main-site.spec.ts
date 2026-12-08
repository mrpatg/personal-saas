/** Unit checks for portal-only mode (no browser or server needed). */
import { test, expect } from '@playwright/test';
import { marketingRedirect, publicHref, mainSiteFor, mainSiteHost } from '../src/lib/main-site';

const main = 'https://example.com';
const portal = (path: string) => new URL(`https://portal.example.com${path}`);

test('off when MAIN_SITE_URL is empty, invalid, or the request is already on the main site', () => {
  expect(mainSiteFor(portal('/'), '')).toBeNull();
  expect(mainSiteFor(portal('/'), 'not a url')).toBeNull();
  expect(mainSiteFor(new URL('https://example.com/services'), main)).toBeNull();
  expect(marketingRedirect(new URL('https://example.com/services'), 'GET', main)).toBeNull();
  expect(marketingRedirect(portal('/services'), 'GET', '')).toBeNull();
});

test('marketing pages on the portal go to the same path on the main site', () => {
  expect(marketingRedirect(portal('/services?x=1'), 'GET', main)).toEqual({ location: 'https://example.com/services?x=1', status: 301 });
  expect(marketingRedirect(portal('/work/speed-fix'), 'HEAD', main)).toEqual({ location: 'https://example.com/work/speed-fix', status: 301 });
  expect(marketingRedirect(portal('/buy/consult'), 'POST', main)).toEqual({ location: 'https://example.com/buy/consult', status: 303 });
});

test('portal pages, legal pages and look-alike paths stay put', () => {
  for (const path of ['/', '/login', '/app/invoices/abc', '/admin', '/privacy', '/terms', '/thanks', '/api/stripe/webhook', '/workshop', '/services-old'])
    expect(marketingRedirect(portal(path), 'GET', main)).toBeNull();
});

test('public links point at the main site only for its pages', () => {
  const href = (h: string) => publicHref(h, portal('/login'), main);
  expect(href('/')).toBe('https://example.com/');
  expect(href('/#contact')).toBe('https://example.com/#contact');
  expect(href('/services#consult')).toBe('https://example.com/services#consult');
  expect(href('/work')).toBe('https://example.com/work');
  expect(href('/login')).toBe('/login');
  expect(href('/privacy')).toBe('/privacy');
  expect(href('mailto:a@b.c')).toBe('mailto:a@b.c');
  expect(publicHref('/services', portal('/login'), '')).toBe('/services');
});

test('main site host, for keeping it out of the canonical redirect', () => {
  expect(mainSiteHost('https://Example.com/')).toBe('example.com');
  expect(mainSiteHost('')).toBe('');
  expect(mainSiteHost('nope')).toBe('');
});
