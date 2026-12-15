import {
  CLOUD_AUTH_ERROR,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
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

test('a deletion answered for an account deleted in another tab shows the deleted-account screen instead of signing out', async () => {
  let deletionRequests = 0;
  const shell = { deleteAccountElsewhere: () => {} };
  const answer: UnroutedAnswer = (url) => {
    switch (url.pathname) {
      case '/v1/me/deletion/preview':
        return Promise.resolve(Response.json(PREVIEW));
      case '/v1/me/deletion/code':
        return Promise.resolve(Response.json({ expiresAt: PREVIEW.deleteAfter }));
      case '/v1/me/deletion':
        deletionRequests += 1;
        shell.deleteAccountElsewhere();
        return Promise.resolve(
          Response.json(
            {
              defined: false,
              code: 'FORBIDDEN',
              message: 'This account was deleted.',
              data: { reason: CLOUD_AUTH_ERROR.accountDeactivated },
            },
            {
              status: 403,
              headers: { [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.accountDeactivated },
            },
          ),
        );
      default:
        return undefined;
    }
  };
  renderCloudWebAt(
    '/~/account/profile',
    { account: JANE, workspaces: [], brains: [] },
    answer,
    (fake) => {
      shell.deleteAccountElsewhere = () => {
        fake.account = { ...JANE, deactivatedAt: new Date(2026, 10, 13, 12).toISOString() };
      };
    },
  );
  const navigations = catchPageNavigations();
  const zone = await screen.findByRole('region', { name: 'Danger zone' });
  await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });
  await userEvent.click(await within(dialog).findByRole('button', { name: 'Email me a code' }));
  await userEvent.type(await within(dialog).findByRole('textbox', { name: 'Code' }), '123456');

  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));

  expect(
    await screen.findByRole('heading', {
      level: 1,
      name: 'This account was deleted on November 13, 2026',
    }),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reactivate account' })).toBeTruthy();
  expect(screen.queryByText("You're signed out")).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(deletionRequests).toBe(1);
  expect(navigations).toEqual([]);
});
