import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('Appearance and editing stays open with device values when its desktop account leaves', async () => {
  let signedIn = true;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
  });
  await opened.shownAt('/~/account');
  await screen.findByText('Follows your account.');
  await opened.endpoint.personalSettings.set({ 'appearance.theme': 'light' });

  await act(async () => {
    signedIn = false;
    opened.endpoint.sendEvent('account');
  });

  await expect.poll(() => screen.queryByText('Follows your account.')).toBeNull();
  await opened.shownAt('/~/account');
  expect(await screen.findByRole('radio', { name: /^Light$/ })).toBeChecked();
});
