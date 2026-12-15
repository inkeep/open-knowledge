import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { closeShell, openShellAt } from './shell-notification-toasts.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

beforeEach(async () => {
  const previousScope = getBrainScope();
  const { innerWidth, innerHeight } = window;
  onTestFinished(async () => {
    try {
      await closeShell();
    } finally {
      act(() => switchBrainScope(previousScope));
      await page.viewport(innerWidth, innerHeight);
    }
  });
  await page.viewport(1200, 740);
});

async function centre() {
  const bar = await screen.findByRole('banner', { name: 'Application' });
  const slot = bar.querySelector<HTMLElement>('[data-app-header-center]');
  if (slot === null) throw new Error('The application header has no centre slot');
  return slot;
}

async function expectOneCentredSearch() {
  const bar = await screen.findByRole('banner', { name: 'Application' });
  const search = await within(await centre()).findByRole('button', { name: SEARCH_NAME });
  expect(within(bar).getAllByRole('button', { name: SEARCH_NAME })).toEqual([search]);
  await expect.element(search).toBeVisible();
  const box = bar.getBoundingClientRect();
  const pill = search.getBoundingClientRect();
  expect(Math.abs(pill.left + pill.width / 2 - (box.left + box.width / 2))).toBeLessThanOrEqual(1);
}

test('the search bar sits alone in the centre of the top bar in a brain and on workspace Home', async () => {
  const { router } = await openShellAt('/acme/roadmap/');
  await expectOneCentredSearch();

  await act(() => router.navigate({ href: '/acme' }));
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/acme'));
  await expectOneCentredSearch();
});

test('workspace settings show a group and a menu named Workspace', async () => {
  await openShellAt('/acme/~/settings/general');
  await screen.findByRole('heading', { name: 'General', level: 1 });
  await screen.findByRole('link', { name: 'General', exact: true });
  const menu = await screen.findByRole('list', { name: 'Workspace', exact: true });
  expect(within(menu).getByRole('link', { name: 'General' })).toBeVisible();
  expect(
    screen.getByText('Workspace', {
      selector: '[data-slot="sidebar-group-label"] span',
      exact: true,
    }),
  ).toBeVisible();
});

test("a brain's old settings address opens its settings over the brain, and Escape closes them", async () => {
  const { router } = await openShellAt('/acme/roadmap/~/settings/general');
  const address = () =>
    `${router.state.resolvedLocation?.pathname}${router.state.resolvedLocation?.searchStr}`;
  const dialog = await screen.findByRole('dialog', { name: 'General' });
  await waitFor(() => expect(address()).toBe('/acme/roadmap/?settings=general'));
  expect(within(dialog).getByRole('navigation', { name: 'Brain settings' })).toBeVisible();
  expect(within(dialog).getByText('Roadmap')).toBeVisible();

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'General' })).toBeNull());
  await waitFor(() => expect(address()).toBe('/acme/roadmap/'));
});
