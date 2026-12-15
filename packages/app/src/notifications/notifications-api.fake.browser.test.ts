import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import recorded from '../../../../test-support/fixtures/notification-list-answers.json' with {
  type: 'json',
};
import {
  BRAIN_ID,
  inboxRow,
  installNotificationsApi,
  notification,
  WORKSPACE_ID,
} from './notifications-api.test-helper';
import type { NotificationItem } from './notifications-client';

const HOUR = 60 * 60_000;

async function storedNotifications(): Promise<NotificationItem[]> {
  const every = recorded.answers.find((answer) => answer.name === 'every notification');
  const [schema] = publicApiContract.me.notifications.list['~orpc'].outputSchemas ?? [];
  if (every === undefined || schema === undefined)
    throw new Error('the recorded answers hold no "every notification" answer to seed from');
  const parsed = await schema['~standard'].validate(every.body);
  if (parsed.issues !== undefined)
    throw new Error(
      `the recorded answer is outside the contract: ${JSON.stringify(parsed.issues)}`,
    );
  return parsed.value.items.toReversed();
}

test.each(recorded.answers)(
  'the notifications fake answers "$name" as the server recorded it',
  async ({ path, status, body }) => {
    const fake = installNotificationsApi();
    fake.items = await storedNotifications();

    const response = await fetch(path);

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
  },
);

function postMarkRead(target: unknown): Promise<Response> {
  return fetch('/v1/me/notifications/mark-read', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(target),
  });
}

async function markRead(target: unknown): Promise<unknown> {
  return (await postMarkRead(target)).json();
}

test('the notifications fake marks a notification about a workspace read by its ID, as the server does', async () => {
  const fake = installNotificationsApi();
  fake.items = [
    notification({
      id: 'added',
      subject: { kind: 'workspace', id: WORKSPACE_ID },
      at: Date.now() - HOUR,
    }),
  ];

  expect(await markRead({ kind: 'notifications', notificationIds: ['added'] })).toEqual({
    marked: 1,
  });
});

test.each([
  ['thread', { kind: 'thread', threadId: 'thread-1', brainId: BRAIN_ID }],
  ['workspace', { kind: 'workspace', workspaceId: WORKSPACE_ID }],
  ['notification IDs', { kind: 'notifications', notificationIds: ['edited'] }],
])(
  "the notifications fake applies the server's cutoff to a %s target for a reply an edit turned into a mention after the request",
  async (_kind, target) => {
    const fake = installNotificationsApi();
    const now = Date.now();
    fake.items = [
      {
        ...notification({
          id: 'edited',
          subject: { kind: 'comment_thread', id: 'thread-1' },
          eventName: 'comment_mention',
          at: now - HOUR,
        }),
        updatedAt: new Date(now + HOUR).toISOString(),
      },
    ];

    expect(await markRead(target)).toMatchObject({ marked: 0 });
    expect(fake.items[0]?.readAt).toBeNull();
  },
);

test('a thread read requires its brain ID and only clears notifications for that thread in that brain', async () => {
  const fake = installNotificationsApi();
  const threadId = 'imported-thread';
  const otherBrain = '12345678-1234-4234-8234-123456789013';
  const subject = { kind: 'comment_thread', id: threadId } as const;
  fake.items = [...inboxRow({ subject }), ...inboxRow({ subject, brainId: otherBrain })];

  const response = await postMarkRead({ kind: 'thread', threadId });
  expect(response.status).toBe(400);
  expect(fake.items.filter((item) => item.readAt === null)).toHaveLength(2);

  expect(await markRead({ kind: 'thread', threadId, brainId: BRAIN_ID })).toEqual({
    marked: 1,
  });
  expect(fake.items.filter((item) => item.readAt === null).map(({ brainId }) => brainId)).toEqual([
    otherBrain,
  ]);
});
