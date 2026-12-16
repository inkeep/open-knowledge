import { act, screen, waitFor, within } from '@testing-library/react';
import { expect } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

export const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
export const INVITATION_TO_NORTHWIND = {
  kind: 'workspace' as const,
  id: 'inv-ws_northwind',
  workspaceId: 'ws_northwind',
  workspaceAlias: 'northwind',
  workspaceName: 'Northwind',
  invitedBy: {
    userId: 'user-inviter',
    name: 'Ada Park',
    image: null,
    email: 'inviter@example.test',
  },
  email: 'sam@example.com',
  role: 'member' as const,
  status: 'pending',
  acceptedByYou: false,
  workspaceRole: 'member' as const,
  brains: [],
  member: false,
  createdAt: '2026-12-01T12:00:00.000Z',
  expiresAt: '2027-01-01T12:00:00.000Z',
};

export async function sizeJoinTestPage(): Promise<void> {
  await page.viewport(1280, 800);
}

const heldAccepts: Array<{ readonly release: () => void }> = [];

export async function cleanUpJoinTestPage(): Promise<void> {
  for (const accept of heldAccepts.splice(0)) accept.release();
  try {
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  } finally {
    act(() => {
      toast.clearAll();
    });
    cleanupCloudWeb();
  }
}

export const NORTHWIND_SHARED_FILE = {
  id: '00000000-0000-4000-8000-000000000011',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
  title: 'Roadmap',
  sharedBy: {
    userId: 'user-sharer',
    name: 'ada@northwind.test',
    image: null,
    email: 'sharer@example.test',
  },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-30T12:00:00.000Z',
  createdAt: '2026-11-30T12:00:00.000Z',
  workspace: { workspaceId: 'ws_northwind', alias: 'northwind', name: 'Northwind' },
  url: 'https://example.com/northwind/handbook#/Roadmap',
};

export async function openAcmeWithAnInvitation({
  sharesAFile = false,
}: {
  readonly sharesAFile?: boolean;
} = {}) {
  const shell = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
    ...(sharesAFile ? { sharedFilePages: [[NORTHWIND_SHARED_FILE]] } : {}),
  });
  renderWithI18n(<BaseToaster />);
  await shell.shownAt('/acme');
  return shell;
}

export async function joinNorthwindFromTheInbox() {
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const inbox = await screen.findByTestId('inbox-popover');
  await userEvent.click(await within(inbox).findByRole('button', { name: 'Join Northwind' }));
}

export function holdAccept(fake: SettingsApiFake, phase: 'request' | 'answer' = 'answer') {
  const accept = fake.hold('me.invitations.accept', { phase });
  heldAccepts.push(accept);
  return accept;
}
