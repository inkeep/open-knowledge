import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { describe, expect, it } from 'vitest';
import { inboxEntries } from './inbox-entries';
import type { NotificationItem } from './notifications-client';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const HANDBOOK = '33333333-3333-4333-8333-333333333333';
const THREAD = '55555555-5555-4555-8555-555555555555';

function person(userId: string, name: string): WriterCredit {
  return {
    createdBy: { id: userId, name, image: null, email: `${userId}@example.com` },
    actor: null,
  };
}

const alex = person('usr_alex', 'Alex');
const priya = person('usr_priya', 'Priya');
const priyasAgent: WriterCredit = { ...priya, actor: { name: 'Claude Code' } };
const dana = person('usr_dana', 'Dana');
const sam = person('usr_sam', 'Sam');

function at(ms: number): string {
  return new Date(ms).toISOString();
}

function comment(
  id: string,
  eventName: 'comment_mention' | 'comment_reply',
  ms: number,
  credit: WriterCredit,
  rest: { readonly title?: string; readonly readAt?: string | null } = {},
): NotificationItem {
  return {
    id,
    eventName,
    workspaceId: WORKSPACE,
    brainId: HANDBOOK,
    title: rest.title ?? 'Roadmap',
    ...credit,
    createdAt: at(ms),
    updatedAt: at(ms),
    readAt: rest.readAt ?? null,
    subject: { kind: 'comment_thread', threadId: THREAD },
  };
}

const splitThread: readonly NotificationItem[] = [
  comment('n5', 'comment_reply', 5_000, alex, { title: 'Roadmap v2' }),
  comment('n4', 'comment_reply', 4_000, priyasAgent),
  comment('n3', 'comment_mention', 3_000, dana),
  comment('n2', 'comment_reply', 2_000, priya),
  comment('n1', 'comment_mention', 1_000, alex),
];

describe('inbox entries', () => {
  it('splits one thread into a replies row and a mentions row, each naming its own actors', () => {
    expect(inboxEntries(splitThread)).toEqual([
      expect.objectContaining({
        subject: { kind: 'comment_thread', id: THREAD },
        brainId: HANDBOOK,
        workspaceId: WORKSPACE,
        title: 'Roadmap v2',
        eventName: 'comment_reply',
        latestAt: at(5_000),
        count: 3,
        unreadCount: 3,
        unreadNotificationIds: ['n5', 'n4', 'n2'],
        actors: [alex, priyasAgent, priya],
      }),
      expect.objectContaining({
        subject: { kind: 'comment_thread', id: THREAD },
        title: 'Roadmap',
        eventName: 'comment_mention',
        latestAt: at(3_000),
        count: 2,
        unreadCount: 2,
        unreadNotificationIds: ['n3', 'n1'],
        actors: [dana, alex],
      }),
    ]);
  });

  it('counts read notifications in a row but not as unread', () => {
    const [row] = inboxEntries([
      comment('n2', 'comment_reply', 2_000, priya),
      comment('n1', 'comment_reply', 1_000, alex, { readAt: at(1_500) }),
    ]);
    expect(row).toMatchObject({ count: 2, unreadCount: 1, unreadNotificationIds: ['n2'] });
  });

  it('names up to three distinct actors, most recent first', () => {
    const [row] = inboxEntries([
      comment('n5', 'comment_reply', 5_000, sam),
      comment('n4', 'comment_reply', 4_000, alex),
      comment('n3', 'comment_reply', 3_000, sam),
      comment('n2', 'comment_reply', 2_000, dana),
      comment('n1', 'comment_reply', 1_000, priya),
    ]);
    expect(row?.actors).toEqual([sam, alex, dana]);
    expect(row?.count).toBe(5);
  });

  it('names two people who share a name apart, and one person through two agents apart', () => {
    const otherAlex = person('usr_alex_two', 'Alex');
    const [row] = inboxEntries([
      comment('n4', 'comment.reply', 4_000, otherAlex),
      comment('n3', 'comment.reply', 3_000, { ...priya, actor: { name: 'Cursor' } }),
      comment('n2', 'comment.reply', 2_000, priyasAgent),
      comment('n1', 'comment.reply', 1_000, alex),
    ]);
    expect(row?.actors).toEqual([otherAlex, { ...priya, actor: { name: 'Cursor' } }, priyasAgent]);
  });

  it('counts a notification that two loaded pages both hold once', () => {
    const repeated = comment('n2', 'comment_reply', 2_000, priya);
    const rows = inboxEntries([repeated, repeated, comment('n1', 'comment_reply', 1_000, alex)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 2, unreadCount: 2, actors: [priya, alex] });
  });

  it('keeps the same thread id in two brains apart', () => {
    const other = '44444444-4444-4444-8444-444444444444';
    const rows = inboxEntries([
      comment('n2', 'comment_reply', 2_000, priya),
      { ...comment('n1', 'comment_reply', 1_000, alex), brainId: other },
    ]);
    expect(rows.map((row) => row.brainId)).toEqual([HANDBOOK, other]);
  });
});
