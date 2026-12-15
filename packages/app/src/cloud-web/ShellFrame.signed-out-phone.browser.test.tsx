import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { endShellAccountSession } from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';

afterEach(() => {
  cleanupCloudWeb();
  localStorage.clear();
});

test('on a phone-width screen signing out opens the sidebar drawer on its notice, and the drawer still dismisses', async () => {
  await page.viewport(390, 844);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
  await shownAt('/acme');
  const trigger = await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');

  act(() => endShellAccountSession());
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  expect(within(drawer).getByText("You're signed out")).toBeTruthy();
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(trigger.getAttribute('aria-disabled')).not.toBe('true');

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Workspace' })).toBeNull());
  expect(trigger.getAttribute('aria-expanded')).toBe('false');

  await userEvent.click(trigger);
  const reopened = await screen.findByRole('dialog', { name: 'Workspace' });
  expect(within(reopened).getByText("You're signed out")).toBeTruthy();
  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();
});
