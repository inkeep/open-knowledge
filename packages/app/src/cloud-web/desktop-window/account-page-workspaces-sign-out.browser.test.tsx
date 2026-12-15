import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a desktop window on /~/account/workspaces goes Home when its account leaves', async () => {
  let signedIn = true;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/workspaces',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
  });
  await opened.shownAt('/~/account/workspaces');
  await screen.findByRole('heading', { name: 'Workspaces', level: 1 });

  await act(async () => {
    signedIn = false;
    opened.endpoint.sendEvent('account');
  });

  await opened.shownAt('/this-device/');
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
});
