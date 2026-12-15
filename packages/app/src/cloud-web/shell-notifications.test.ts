import { expect, it } from 'vitest';
import { type InboxEntry, inboxEntries } from '@/notifications/inbox-entries';
import type { NotificationItem } from '@/notifications/notifications-client';
import type { SharedFile } from './shared-files';
import type { ShellBrain, ShellWorkspace } from './shell-lists';
import { shellBellDestination } from './shell-notifications';

const workspace: ShellWorkspace = {
  workspaceId: 'acme',
  name: 'Acme',
  alias: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: false,
  canUpdate: false,
  canManageMembers: false,
};

const brain: ShellBrain = {
  brainId: '00000000-0000-4000-8000-000000000001',
  name: 'Product',
  description: '',
  alias: 'product',
  audience: 'restricted',
  availability: 'ready',
  lastOpenedAt: null,
};

const common = {
  id: 'n1',
  workspaceId: workspace.workspaceId,
  brainId: brain.brainId,
  title: 'Q4 roadmap',
  createdBy: { userId: 'usr_lead', name: 'Lead', image: null, email: 'usr_lead@example.com' },
  actor: null,
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
  readAt: null,
} as const;

function entry(item: NotificationItem): InboxEntry {
  const [row] = inboxEntries([item]);
  if (row === undefined) throw new Error('the notification made no inbox row');
  return row;
}

const SHARED_DOCUMENT_ID = '00000000-0000-4000-8000-0000000000d1';

const sharedFile: SharedFile = {
  id: SHARED_DOCUMENT_ID,
  brainId: brain.brainId,
  title: 'q4-roadmap',
  sharedBy: { userId: 'user-sharer', name: 'Lead', image: null, email: 'sharer@example.test' },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspace: { workspaceId: workspace.workspaceId, alias: workspace.alias, name: workspace.name },
  url: 'https://example.com/acme/private-plans/~/plans/q4-roadmap',
};

const context = { workspace, brains: [brain], openBrain: null, sharedFiles: [] };

it('opens a shared file at its own address, found in the files shared with you', () => {
  expect(
    shellBellDestination(
      entry({
        ...common,
        eventName: 'document_shared',
        subject: { kind: 'document', documentId: SHARED_DOCUMENT_ID },
      }),
      {
        ...context,
        brains: [],
        sharedFiles: [sharedFile],
      },
    ),
  ).toStrictEqual({
    kind: 'shared-file',
    href: '/acme/private-plans/~/plans/q4-roadmap',
    target: { workspace: 'acme', brain: 'private-plans', hash: '/plans/q4-roadmap' },
    name: 'q4-roadmap',
  });
});

it('opens nothing for a file no longer shared with you rather than sending the reader to the brain root', () => {
  expect(
    shellBellDestination(
      entry({
        ...common,
        eventName: 'document_shared',
        subject: { kind: 'document', documentId: SHARED_DOCUMENT_ID },
      }),
      context,
    ),
  ).toBeNull();
});

it('switches to the brain for a membership_added notification about it', () => {
  expect(
    shellBellDestination(
      entry({
        ...common,
        eventName: 'membership_added',
        subject: { kind: 'brain', brainId: brain.brainId },
      }),
      context,
    ),
  ).toMatchObject({ kind: 'switch', href: '/acme/product/' });
});

it('switches to the brain at the thread for a comment notification', () => {
  expect(
    shellBellDestination(
      entry({
        ...common,
        eventName: 'comment_reply',
        subject: { kind: 'comment_thread', threadId: 'thread-1' },
      }),
      context,
    ),
  ).toMatchObject({ kind: 'switch', href: '/acme/product/?thread=thread-1' });
});

it.each([
  {
    item: {
      ...common,
      brainId: null,
      eventName: 'invitation_accepted',
      subject: { kind: 'invitation', invitationId: 'inv_1' },
    },
    page: 'members',
    href: '/acme/~/settings/members',
  },
  {
    item: {
      ...common,
      brainId: null,
      eventName: 'membership_joined',
      subject: { kind: 'member', userId: 'usr_joiner' },
    },
    page: 'members',
    href: '/acme/~/settings/members',
  },
  {
    item: {
      ...common,
      brainId: null,
      eventName: 'membership_added',
      subject: { kind: 'workspace', workspaceId: workspace.workspaceId },
    },
    page: 'home',
    href: '/acme',
  },
] as const)(
  'a $item.eventName notification opens the workspace $page page in the app',
  ({ item, page, href }) => {
    expect(shellBellDestination(entry(item), context)).toStrictEqual({
      kind: 'page',
      page,
      href,
    });
  },
);
