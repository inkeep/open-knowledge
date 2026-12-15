import { assert, expect, test } from 'vitest';
import recorded from '../../../../../test-support/fixtures/notification-list-answers.json' with {
  type: 'json',
};
import { createPublicApiClient } from '../../public-api/client.ts';
import { NotificationListSchema } from '../../public-api/schemas.ts';
import { NotificationsTopicEventSchema } from './notifications.ts';

const arrival = recorded.answers.find((answer) => answer.name === 'arrival');
assert.isDefined(arrival);
const [first, known] = NotificationListSchema.parse(arrival.body).items;
const update = {
  kind: 'update',
  cloudOrigin: 'https://cloud.example',
  accountId: recorded.reader,
  serverTime: null,
  unread: 2,
};

test('the notifications topic preserves decoded subjects, known siblings and the unread total', async () => {
  const raw = { kind: 'unknown', raw: { kind: 'tag', name: 'roadmap' }, label: 'New' };
  const items = [{ ...first, subject: raw }, known];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: update.cloudOrigin,
    validation: 'except-outputs',
    fetch: async () => Response.json({ items, nextCursor: null }),
  });
  const page = await client.me.notifications.list({ unread: true });
  const frame: unknown = JSON.parse(JSON.stringify({ ...update, items: page.items }));
  expect(NotificationsTopicEventSchema.safeParse(frame)).toStrictEqual({
    success: true,
    data: { ...update, items: [{ ...first, subject: { kind: 'unknown', raw } }, known] },
  });
});

test('the notifications topic rejects an unknown subject whose raw object has no kind', () => {
  const items = [{ ...first, subject: { kind: 'unknown', raw: {} } }, known];
  expect(NotificationsTopicEventSchema.safeParse({ ...update, items }).success).toBe(false);
});
