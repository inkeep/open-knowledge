import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test("signed in with the Cloud unreachable, the doorway's Go to Home reaches This Mac's Home", async () => {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId: 'usr_ada',
        email: null,
        saved: true,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      for (const operation of ['me.get', 'workspaces.list', 'me.sharedDocuments.list'] as const)
        endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
  expect(
    await screen.findByRole('heading', { name: "Your account couldn't be loaded." }),
  ).toBeTruthy();

  await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }));

  await window.shownAt('/this-device/');
});
