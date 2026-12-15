import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { endShellAccountSession } from './shell-data';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  window.history.replaceState(null, '', '/');
});

test('the keyboard shortcut opens Settings from a Cloud workspace and Back returns to it', async () => {
  const { router, shownAt } = renderCloudWebAt('/acme/', {
    workspaces: [{ workspaceId: 'ws_acme', alias: 'acme', name: 'Acme' }],
    brains: [],
  });
  await shownAt('/acme/');
  await screen.findByRole('banner', { name: 'Application' });
  await userEvent.keyboard('{Control>},{/Control}');
  await shownAt('/~/account');
  expect(
    await screen.findByRole('heading', { name: 'Appearance and editing', level: 1 }),
  ).toBeVisible();
  await act(async () => router.history.back());
  await shownAt('/acme/');
});

test('a Cloud web Profile page keeps its signed-out heading after the account session ends', async () => {
  const { shownAt } = renderCloudWebAt('/~/account/profile', { workspaces: [], brains: [] });
  await shownAt('/~/account/profile');
  await screen.findByRole('heading', { name: 'Profile', level: 1 });

  act(() => endShellAccountSession());

  expect(await screen.findByText("You're signed out")).toBeVisible();
  await shownAt('/~/account/profile');
  expect(screen.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
});
