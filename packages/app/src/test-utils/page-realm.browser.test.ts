import { afterEach, expect, test } from 'vitest';
import { openPage } from './page-realm.test-helper';

type PageAccountModule = typeof import('@/lib/page-account');

afterEach(() => {
  sessionStorage.clear();
});

test('each page loads its own copy of a module, so state one page set is gone on the next', async () => {
  const first = await openPage('/projects/p1/');
  const firstAccount = await first.load<PageAccountModule>('/src/lib/page-account.ts');
  expect(firstAccount.bindPageAccount('user-ada')).toBe(true);
  expect(firstAccount.pageAccountId()).toBe('user-ada');

  const next = await openPage('/projects/p1/');
  const nextAccount = await next.load<PageAccountModule>('/src/lib/page-account.ts');

  expect(nextAccount).not.toBe(firstAccount);
  expect(nextAccount.pageAccountId()).toBeNull();
  expect(firstAccount.pageAccountId()).toBe('user-ada');
});

test("pages share the tab's session storage, as one tab's pages do", async () => {
  const first = await openPage('/projects/p1/');
  first.window.sessionStorage.setItem('carried', 'yes');

  const next = await openPage('/acme/notes/');

  expect(next.window.sessionStorage.getItem('carried')).toBe('yes');
  expect(sessionStorage.getItem('carried')).toBe('yes');
});

test('a page sits at the address it was opened at, and records document loads instead of leaving', async () => {
  const page = await openPage('/projects/p1/#upload-request=r1');
  expect(page.window.location.pathname).toBe('/projects/p1/');
  expect(page.window.location.hash).toBe('#upload-request=r1');

  page.window.history.pushState(null, '', '/projects/p1/notes.md');
  page.window.location.assign('/projects/p1/login?return_to=here');
  page.window.location.replace('/acme/notes/login');

  await expect.poll(() => page.loads().length).toBe(2);
  expect(page.loads().map((load) => new URL(load.url).pathname)).toEqual([
    '/projects/p1/login',
    '/acme/notes/login',
  ]);
  expect(page.window.location.pathname).toBe('/projects/p1/notes.md');
});
