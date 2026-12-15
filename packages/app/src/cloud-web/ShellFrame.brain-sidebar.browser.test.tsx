import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { ACME, closeShell, openShellAt } from './shell-notification-toasts.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';
const ARCHIVE = 'archive';

afterEach(async () => {
  await closeShell();
  act(() => switchBrainScope(getBrainScope()));
});

function sidebarExpanded(): string | null {
  return screen.getByRole('button', { name: 'Workspace sidebar' }).getAttribute('aria-expanded');
}

test('inside a brain the sidebar starts collapsed on every entry, and opening it there leaves the saved workspace layout alone', async () => {
  const { router } = await openShellAt('/acme');
  await screen.findByRole('button', { name: 'Workspace sidebar' });
  expect(sidebarExpanded()).toBe('true');

  const openBrain = () =>
    act(() =>
      router.navigate({
        to: '/$workspace/$brain/',
        params: { workspace: ACME.alias, brain: ARCHIVE },
      }),
    );
  await openBrain();
  await waitFor(() => expect(sidebarExpanded()).toBe('false'));

  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
  await waitFor(() => expect(sidebarExpanded()).toBe('true'));
  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();

  await act(() => router.navigate({ to: '/$workspace', params: { workspace: ACME.alias } }));
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/acme'));
  expect(sidebarExpanded()).toBe('true');

  await openBrain();
  await waitFor(() => expect(sidebarExpanded()).toBe('false'));
});
