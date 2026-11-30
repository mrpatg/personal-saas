/** Unit checks for the main-domain redirect (no browser or server needed). */
import { test, expect } from '@playwright/test';
import { canonicalRedirect } from '../src/lib/canonical';

const hosts = ['portal.example.com', 'example.com', 'www.example.com'];
const go = (href: string, method = 'GET', primary = 'example.com') => canonicalRedirect(new URL(href), method, primary, hosts);

test('other custom domains redirect to the main one, keeping the path', () => {
  expect(go('https://portal.example.com/app/invoices/abc?x=1')).toBe('https://example.com/app/invoices/abc?x=1');
  expect(go('https://www.example.com/')).toBe('https://example.com/');
});

test('the main domain, previews, local dev and non-GET requests are left alone', () => {
  expect(go('https://example.com/login')).toBeNull();
  expect(go('https://my-branch-site.someone.workers.dev/')).toBeNull();
  expect(go('http://localhost:8788/')).toBeNull();
  expect(go('https://portal.example.com/api/stripe/webhook', 'POST')).toBeNull();
  expect(go('https://portal.example.com/', 'GET', '')).toBeNull();
});
