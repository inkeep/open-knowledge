import { screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  cleanupCloudWeb,
  renderCloudWebAt,
  type UnroutedAnswer,
} from '@/cloud-web/cloud-web-shell.test-helper';
import type { AccountDeletionPreview } from '@/lib/data/account-deletion';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';

const JANE = {
  userId: 'user_jane_doe_000000000000000000000',
  name: 'Jane Doe',
  email: 'jane@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
} as const;

const PREVIEW: AccountDeletionPreview = {
  digest: 'digest-plain',
  email: 'jane@example.com',
  deleteAfter: new Date(2026, 11, 14, 12).toISOString(),
  blockers: [],
  personalWorkspaces: [],
  soleOwnedWorkspaces: [],
  workspaceMembers: [],
  deletedBrains: [],
  leavingWorkspaces: [],
  billingContactWorkspaces: [],
};

afterEach(() => {
  cleanupCloudWeb();
  localStorage.clear();
});

test('a deletion answered as signed out ends the session instead of offering a retry', async () => {
  let deletionRequests = 0;
  const answer: UnroutedAnswer = (url) => {
    switch (url.pathname) {
      case '/v1/me/deletion/preview':
        return Promise.resolve(Response.json(PREVIEW));
      case '/v1/me/deletion/code':
        return Promise.resolve(Response.json({ expiresAt: PREVIEW.deleteAfter }));
      case '/v1/me/deletion':
        deletionRequests += 1;
        return Promise.resolve(Response.json({ code: 'unauthorized' }, { status: 401 }));
      default:
        return undefined;
    }
  };
  renderCloudWebAt('/~/account/profile', { account: JANE, workspaces: [], brains: [] }, answer);
  const navigations = catchPageNavigations();
  const zone = await screen.findByRole('region', { name: 'Danger zone' });
  await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });
  await userEvent.click(await within(dialog).findByRole('button', { name: 'Email me a code' }));
  await userEvent.type(await within(dialog).findByRole('textbox', { name: 'Code' }), '123456');

  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));

  expect(await screen.findAllByText("You're signed out")).not.toHaveLength(0);
  expect(screen.getAllByRole('button', { name: 'Sign in again' })).not.toHaveLength(0);
  expect(screen.queryByText("Couldn't delete your account. Try again.")).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(deletionRequests).toBe(1);
  expect(navigations).toEqual([]);
});
