import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { resetPageAccountForTests } from '@/lib/page-account';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';

const PROFILE_PATH = '/~/account/profile';

beforeEach(resetPageAccountForTests);

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function openProfile(openExternal: () => Promise<void>): Promise<OpenedDesktopWindow> {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: PROFILE_PATH,
    answers: { openExternal },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt(PROFILE_PATH);
  return opened;
}

test('Delete account in a desktop window opens Profile in the browser, where the account can be deleted', async () => {
  const opened = await openProfile(async () => {});

  const link = await screen.findByRole('link', { name: 'Delete account' });
  expect(link).toHaveAccessibleDescription('Opens in your browser');
  await userEvent.click(link);

  expect(opened.bridge.requests.openExternal).toEqual([`${DESKTOP_CLOUD_SERVER}${PROFILE_PATH}`]);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(
    opened.endpoint.requests.filter(({ url }) => url.pathname.startsWith('/v1/me/deletion')),
  ).toEqual([]);
});

test('Delete account says so when the browser could not be opened', async () => {
  await openProfile(async () => {
    throw new Error('no browser');
  });

  await userEvent.click(await screen.findByRole('link', { name: 'Delete account' }));

  expect(await screen.findByText("Couldn't open the link.")).toBeVisible();
});
