import { expect, it } from 'vitest';
import { inboxEntries } from './inbox-entries';
import { notificationWorkspacePath } from './inbox-entry-target';
import type { NotificationItem } from './notifications-client';

const BRAIN = '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61';

const common = {
  id: 'n1',
  workspaceId: 'ws_acme',
  brainId: null,
  title: 'Acme',
  createdBy: { userId: 'usr_joiner', name: 'Jo', image: null, email: 'usr_joiner@example.com' },
  actor: null,
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
  readAt: null,
} as const;

function pathOf(item: NotificationItem): string | null {
  const [entry] = inboxEntries([item]);
  if (entry === undefined) throw new Error('the notification made no inbox row');
  return notificationWorkspacePath(entry);
}

it.each([
  {
    item: {
      ...common,
      eventName: 'invitation_accepted',
      subject: { kind: 'invitation', invitationId: 'inv_1' },
    },
    path: '/~/workspaces/ws_acme/settings/members',
  },
  {
    item: {
      ...common,
      eventName: 'invitation_sent',
      subject: { kind: 'invitation', invitationId: 'inv_2' },
    },
    path: '/~/workspaces/ws_acme/settings/members',
  },
  {
    item: {
      ...common,
      eventName: 'membership_joined',
      subject: { kind: 'member', userId: 'usr_joiner' },
    },
    path: '/~/workspaces/ws_acme/settings/members',
  },
  {
    item: {
      ...common,
      eventName: 'membership_added',
      subject: { kind: 'workspace', workspaceId: 'ws_acme' },
    },
    path: '/~/workspaces/ws_acme',
  },
] as const)('a $item.eventName notification opens $path', ({ item, path }) => {
  expect(pathOf(item)).toBe(path);
});

it.each([
  {
    ...common,
    eventName: 'membership_added',
    brainId: BRAIN,
    subject: { kind: 'brain', brainId: BRAIN },
  },
  {
    ...common,
    eventName: 'comment_mention',
    brainId: BRAIN,
    subject: { kind: 'comment_thread', threadId: 'thread-1' },
  },
  {
    ...common,
    eventName: 'document_shared',
    brainId: BRAIN,
    subject: { kind: 'document', documentId: 'doc_1' },
  },
] as const)('a $eventName notification in a brain has no workspace page to open', (item) => {
  expect(pathOf(item)).toBeNull();
});
