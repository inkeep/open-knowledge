import { type NotificationItem, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import type { CloudCall, CloudReply } from '../endpoint/cloud-stand-in.test-helper.ts';

export type FeedNotification = NotificationItem;

export type FeedRead = 'arrivals' | 'count';

export const FEED_DATE = 'Sat, 14 Nov 2026 06:00:00 GMT';

export const FEED_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const BRAIN_ID = '33333333-3333-4333-8333-333333333333';
const READ_AT = '2026-11-14T05:59:00.000Z';

const padded = (n: number) => String(n).padStart(12, '0');

export function notificationOf(accountId: string, n: number, title = `Doc ${n}`): FeedNotification {
  const at = new Date(Date.UTC(2026, 10, 14, 5, 0, 0, n)).toISOString();
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${padded(n)}:${accountId}`,
    eventName: 'comment_mention',
    workspaceId: FEED_WORKSPACE_ID,
    brainId: BRAIN_ID,
    title,
    createdBy: {
      userId: 'usr_teammate00001',
      name: 'A teammate',
      image: null,
      email: 'teammate@example.com',
    },
    actor: null,
    createdAt: at,
    updatedAt: at,
    readAt: null,
    subject: { kind: 'comment_thread', threadId: `55555555-5555-4555-8555-${padded(n)}` },
  };
}

export function feedReadOf(call: CloudCall): FeedRead | undefined {
  const address = new URL(call.target, 'http://cloud.invalid');
  if (call.method !== 'GET' || address.pathname !== '/v1/me/notifications') return undefined;
  return address.searchParams.get('limit') === '0' ? 'count' : 'arrivals';
}

export interface NotificationFeedCall {
  readonly read: FeedRead;
  readonly accountId: string | undefined;
  readonly cursor: string | null;
}

export interface NotificationFeed {
  readonly calls: readonly NotificationFeedCall[];
  add(accountId: string, ...items: readonly FeedNotification[]): void;
  markRead(accountId: string, ...ids: readonly string[]): void;
  holdNext(read: FeedRead): Promise<() => void>;
  answer(call: CloudCall, reply: CloudReply): boolean;
}

interface Issue {
  readonly path?: unknown;
  readonly message: string;
}

const listProcedure = publicApiContract.me.notifications.list['~orpc'];
const [listInput] = listProcedure.inputSchemas ?? [];
const [listOutput] = listProcedure.outputSchemas ?? [];

function badRequest(issues: readonly Issue[]) {
  return {
    defined: true,
    code: 'BAD_REQUEST',
    message: 'Input validation failed',
    data: {
      issues: issues.map(({ path, message }) => ({ path, message })),
      type: 'urn:openknowledge:error:invalid-request',
    },
  };
}

function encodeCursor(item: FeedNotification): string {
  return Buffer.from(JSON.stringify([Date.parse(item.updatedAt), item.id])).toString('base64url');
}

function decodeCursor(cursor: string): readonly [number, string] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      typeof value[1] === 'string'
      ? [value[0], value[1]]
      : null;
  } catch {
    return null;
  }
}

function newestFirst(left: FeedNotification, right: FeedNotification): number {
  const byTime = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  if (byTime !== 0) return byTime;
  return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
}

function olderThan(item: FeedNotification, [at, id]: readonly [number, string]): boolean {
  const updatedAt = Date.parse(item.updatedAt);
  return updatedAt < at || (updatedAt === at && item.id < id);
}

export function createNotificationFeed(
  accountOf: (accessToken: string) => string | undefined,
  options: { readonly date?: string } = {},
): NotificationFeed {
  if (listInput === undefined || listOutput === undefined)
    throw new Error('the notification list operation declares no input or output schema');
  const stored = new Map<string, FeedNotification[]>();
  const calls: NotificationFeedCall[] = [];
  let holding: { readonly read: FeedRead; readonly arrived: (release: () => void) => void } | null =
    null;
  const headers = { 'content-type': 'application/json', date: options.date ?? FEED_DATE };

  const respond = async (accountId: string, address: URL, reply: CloudReply) => {
    const parsed = await listInput['~standard'].validate(Object.fromEntries(address.searchParams));
    if (parsed.issues !== undefined)
      return reply.send(400, JSON.stringify(badRequest(parsed.issues)), headers);
    const { workspaceId, unread, cursor, limit, includeTotalCount } = parsed.value;
    const after = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && after === null)
      return reply.send(
        400,
        JSON.stringify(badRequest([{ path: ['cursor'], message: 'Invalid cursor' }])),
        headers,
      );
    const matching = (stored.get(accountId) ?? [])
      .filter(
        (item) =>
          (workspaceId === undefined || item.workspaceId === workspaceId) &&
          (!unread || item.readAt === null),
      )
      .toSorted(newestFirst);
    const rest = after === null ? matching : matching.filter((item) => olderThan(item, after));
    const items = rest.slice(0, limit);
    const last = items.at(-1);
    const published = await listOutput['~standard'].validate({
      items,
      nextCursor: rest.length > limit && last !== undefined ? encodeCursor(last) : null,
      ...(includeTotalCount ? { totalCount: matching.length } : {}),
    });
    if (published.issues !== undefined)
      throw new Error(
        `the feed answered outside the contract: ${JSON.stringify(published.issues)}`,
      );
    reply.send(200, JSON.stringify(published.value), headers);
  };

  return {
    calls,
    add: (accountId, ...added) => {
      stored.set(accountId, [...(stored.get(accountId) ?? []), ...added]);
    },
    markRead: (accountId, ...ids) => {
      stored.set(
        accountId,
        (stored.get(accountId) ?? []).map((item) =>
          ids.includes(item.id) ? { ...item, readAt: READ_AT } : item,
        ),
      );
    },
    holdNext: (read) =>
      new Promise((arrived) => {
        holding = { read, arrived };
      }),
    answer: (call, reply) => {
      const read = feedReadOf(call);
      if (read === undefined) return false;
      const address = new URL(call.target, 'http://cloud.invalid');
      const bearer = String(call.headers.authorization ?? '').replace(/^Bearer /, '');
      const accountId = accountOf(bearer);
      calls.push({ read, accountId, cursor: address.searchParams.get('cursor') });
      if (accountId === undefined) {
        reply.send(401, '{}', { 'content-type': 'application/json' });
        return true;
      }
      const held = holding;
      if (held?.read === read) {
        holding = null;
        held.arrived(() => void respond(accountId, address, reply));
        return true;
      }
      void respond(accountId, address, reply);
      return true;
    },
  };
}
