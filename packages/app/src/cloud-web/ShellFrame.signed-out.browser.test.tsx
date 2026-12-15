import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { endShellAccountSession } from './shell-data';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';

afterEach(() => {
  cleanupCloudWeb();
  localStorage.clear();
});

test('while signed out the sidebar stays open, its trigger is unavailable, and the saved sidebar layout is kept', async () => {
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
  await shownAt('/acme');
  const signedInTrigger = await screen.findByRole('button', { name: 'Workspace sidebar' });
  expect(signedInTrigger.getAttribute('aria-expanded')).toBe('true');

  act(() => endShellAccountSession());
  await screen.findByText("You're signed out");

  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();
  const trigger = screen.getByRole('button', { name: 'Workspace sidebar' });
  trigger.focus();
  expect(trigger).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText("You're signed out")).toBeTruthy();
  expect(trigger.getAttribute('aria-disabled')).toBe('true');
});
