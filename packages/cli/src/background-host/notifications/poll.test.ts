import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARRIVAL_PAGE_SIZE, ARRIVAL_PAGES_PER_READ } from '@inkeep/openknowledge-core/public-api';
import {
  CONTROL_MAX_FRAME_BYTES,
  type ControlClient,
  type ControlServer,
  connectControlSocket,
  controlEventBytes,
  ensurePrivateRunDir,
  type NotificationsTopicEvent,
  NotificationsTopicEventSchema,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { BRAIN_INVALID_TOKEN_CHALLENGE } from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import recorded from '../../../../../test-support/fixtures/notification-list-answers.json' with {
  type: 'json',
};
import { type CloudStandIn, startCloudStandIn } from '../endpoint/cloud-stand-in.test-helper.ts';
import { createHostHome, type HostHome } from '../testing/host-process.test-helper.ts';
import {
  createNotificationFeed,
  FEED_DATE,
  type FeedNotification,
  feedReadOf,
  type NotificationFeed,
  notificationOf,
  OTHER_WORKSPACE_ID,
} from './notification-feed.test-helper.ts';
import {
  NOTIFICATION_ROUND_MAX_MS,
  NOTIFICATION_ROUND_MIN_MS,
  type NotificationPoll,
  type NotificationPollAccount,
  serverTimeOf,
  startNotificationPoll,
} from './poll.ts';

const ACCOUNT = 'usr_pollaccount';
const SERVER_TIME = '2026-11-14T06:00:00.000Z';

interface Subscriber {
  readonly client: ControlClient;
  readonly messages: NotificationsTopicEvent[];
}

let hostHome: HostHome;
let cloud: CloudStandIn;
let feed: NotificationFeed;
let control: ControlServer | undefined;
let poll: NotificationPoll | undefined;
let clients: ControlClient[];
let armed: (() => void) | undefined;
let armedWaiters: (() => void)[];
let delays: number[];
let rejected: string[];
let logged: string[];
let refuseNextFeedRead: boolean;
let failNextUnreadRead: boolean;
let publishReachesNobody: boolean;

beforeEach(async () => {
  hostHome = createHostHome();
  ensurePrivateRunDir(hostHome.paths);
  cloud = await startCloudStandIn();
  feed = createNotificationFeed((token) =>
    token.startsWith(`token-${ACCOUNT}-`) ? ACCOUNT : undefined,
  );
  clients = [];
  armed = undefined;
  armedWaiters = [];
  delays = [];
  rejected = [];
  logged = [];
  refuseNextFeedRead = false;
  failNextUnreadRead = false;
  publishReachesNobody = false;
  cloud.answerApi((call, reply) => {
    if (refuseNextFeedRead && feedReadOf(call) === 'arrivals') {
      refuseNextFeedRead = false;
      return reply.send(401, '{}', {
        'content-type': 'application/json',
        'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
      });
    }
    if (failNextUnreadRead && feedReadOf(call) === 'count') {
      failNextUnreadRead = false;
      return reply.send(500, '{}', { 'content-type': 'application/json' });
    }
    if (!feed.answer(call, reply)) reply.send(404, '{}');
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await poll?.close();
  poll = undefined;
  await control?.close();
  control = undefined;
  await cloud.down();
  hostHome.remove();
});

const account: NotificationPollAccount = {
  signedInAccount: async () => ({
    status: 'signed-in',
    accountId: ACCOUNT,
    email: null,
    saved: true,
  }),
  apiToken: async () => ({
    kind: 'token',
    token: {
      accessToken: `token-${ACCOUNT}-${rejected.length}`,
      expiresAt: Date.now() + 600_000,
      clientId: 'test-desktop',
      issuer: 'https://issuer.example',
    },
  }),
  rejectToken: (_origin, token) => {
    rejected.push(token);
  },
  onAccountChange: () => () => undefined,
};

const nextRoundEnd = () => new Promise<void>((resolve) => armedWaiters.push(resolve));

async function startPoll(pollAccount: NotificationPollAccount = account): Promise<void> {
  const started = startNotificationPoll({
    origin: cloud.origin,
    account: pollAccount,
    positionsPath: positionsPath(),
    publish: (event) =>
      publishReachesNobody ? 0 : (control?.publish('notifications', event) ?? 0),
    log: (line) => {
      logged.push(line);
    },
    setTimer: (run, ms) => {
      delays.push(ms);
      armed = run;
      for (const waiter of armedWaiters.splice(0)) waiter();
      return run;
    },
    clearTimer: (handle) => {
      if (armed === handle) armed = undefined;
    },
    random: () => 0.5,
  });
  poll = started;
  control = await serveControlSocket(hostHome.paths, {
    hello: () => ({ pid: process.pid, port: 1, version: 'test', host: 'app' }),
    handlers: {},
    onTopicsChanged: (connection) => {
      if (connection.topics.has('notifications')) started.subscribed(connection.id);
    },
    onConnectionClosed: (connection) => started.unsubscribed(connection.id),
  });
}

async function subscribe(): Promise<Subscriber> {
  const client = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(client);
  const messages: NotificationsTopicEvent[] = [];
  const ended = nextRoundEnd();
  await client.subscribe(['notifications'], (topic, event) => {
    if (topic === 'notifications') messages.push(NotificationsTopicEventSchema.parse(event));
  });
  await ended;
  return { client, messages };
}

async function delivered(...subscribers: Subscriber[]): Promise<void> {
  for (const { client } of subscribers) await client.request('subscribe', { topics: [] });
}

async function nextRound(...subscribers: Subscriber[]): Promise<void> {
  const run = armed;
  if (run === undefined) throw new Error('no round is armed');
  armed = undefined;
  const ended = nextRoundEnd();
  run();
  await ended;
  await delivered(...subscribers);
}

const message = (items: readonly FeedNotification[], unread: number) => ({
  kind: 'update',
  cloudOrigin: cloud.origin,
  accountId: ACCOUNT,
  serverTime: SERVER_TIME,
  items,
  unread,
});

const itemsOf = (from: number, count: number, title?: (n: number) => string) =>
  Array.from({ length: count }, (_, index) =>
    notificationOf(ACCOUNT, from + index, title?.(from + index)),
  );

const positionsPath = () => join(hostHome.paths.dataDir, 'notification-positions.json');

test('while a client is subscribed, each round publishes the notifications new since the last, each once and unchanged, with the account, the server’s time and the unread total, and nothing is read from the Cloud before the first subscriber or after the last one leaves', async () => {
  feed.add(ACCOUNT, ...itemsOf(1, 5));
  await startPoll();
  const unsubscribed = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(unsubscribed);
  expect(await unsubscribed.request('subscribe', { topics: ['menu'] })).toEqual({
    topics: ['menu'],
  });
  const beforeTheFirstSubscriber = { calls: [...cloud.calls], armed };

  const subscriber = await subscribe();
  await delivered(subscriber);
  const [first, second, third] = [itemsOf(11, 2), itemsOf(13, 1), itemsOf(14, 1)];
  feed.add(ACCOUNT, ...first);
  await nextRound(subscriber);
  feed.add(ACCOUNT, ...second);
  await nextRound(subscriber);
  await nextRound(subscriber);
  const readsWhileSubscribed = cloud.calls.length;
  subscriber.client.close();
  await vi.waitFor(() => expect(armed).toBeUndefined());
  feed.add(ACCOUNT, ...third);

  expect(beforeTheFirstSubscriber).toEqual({ calls: [], armed: undefined });
  expect(subscriber.messages).toEqual([
    message([], 5),
    message(first.toReversed(), 7),
    message(second, 8),
  ]);
  expect(readsWhileSubscribed).toBeGreaterThan(0);
  expect(cloud.calls).toHaveLength(readsWhileSubscribed);
  expect(logged).toEqual([]);
  expect(
    delays.every((ms) => ms >= NOTIFICATION_ROUND_MIN_MS && ms < NOTIFICATION_ROUND_MAX_MS),
  ).toBe(true);
});

test('a round with more notifications than a page or a control frame holds publishes the newest a round reads, each once and newest first, in messages that each fit a frame and carry the round’s unread total, and the next round publishes none of them again', async () => {
  const perRound = ARRIVAL_PAGE_SIZE * ARRIVAL_PAGES_PER_READ;
  const waiting = itemsOf(1, perRound + 50, (n) =>
    `A document with a long name, number ${n} `.repeat(6),
  );
  await startPoll();
  const subscriber = await subscribe();
  feed.add(ACCOUNT, ...waiting);

  await nextRound(subscriber);
  const firstRound = subscriber.messages.slice(1);
  await nextRound(subscriber);

  expect(firstRound.length).toBeGreaterThan(1);
  for (const sent of firstRound) {
    expect(controlEventBytes('notifications', sent)).toBeLessThanOrEqual(CONTROL_MAX_FRAME_BYTES);
    expect({ ...sent, items: [] }).toEqual(message([], waiting.length));
  }
  expect(firstRound.flatMap(({ items }) => items)).toEqual(waiting.toReversed().slice(0, perRound));
  expect(subscriber.messages).toHaveLength(1 + firstRound.length);
});

test('the unread total is how many of the account’s notifications are unread across every workspace, a total lowered by reads with nothing new is published, and a client that subscribes when nothing has changed gets a message, as the others do', async () => {
  const here = itemsOf(1, 3);
  const elsewhere = { ...notificationOf(ACCOUNT, 4), workspaceId: OTHER_WORKSPACE_ID };
  const alreadyRead = notificationOf(ACCOUNT, 5);
  feed.add(ACCOUNT, ...here, elsewhere, alreadyRead);
  feed.markRead(ACCOUNT, alreadyRead.id);
  await startPoll();
  const first = await subscribe();
  feed.markRead(ACCOUNT, ...here.map(({ id }) => id));
  await nextRound(first);
  await nextRound(first);

  const second = await subscribe();
  await delivered(first, second);

  expect(first.messages).toEqual([message([], 4), message([], 1), message([], 1)]);
  expect(second.messages).toEqual([message([], 1)]);
});

test('a token the Cloud refuses on the feed is marked refused and the round publishes nothing, and the next round renews it and publishes what was waiting', async () => {
  feed.add(ACCOUNT, ...itemsOf(1, 1));
  await startPoll();
  const subscriber = await subscribe();
  const waiting = itemsOf(2, 2);
  feed.add(ACCOUNT, ...waiting);
  refuseNextFeedRead = true;

  await nextRound(subscriber);
  const afterTheRefusal = [...subscriber.messages];
  await nextRound(subscriber);

  expect(rejected).toEqual([`token-${ACCOUNT}-0`]);
  expect(afterTheRefusal).toEqual([message([], 1)]);
  expect(subscriber.messages).toEqual([message([], 1), message(waiting.toReversed(), 3)]);
  expect(feed.calls.at(-1)?.accountId).toBe(ACCOUNT);
});

test('a stop while a round waits for its token ends that wait, so the stop never waits on the account holder', async () => {
  const tokenAsked = Promise.withResolvers<AbortSignal | undefined>();
  let answer: () => void = () => undefined;
  await startPoll({
    ...account,
    apiToken: (_origin, options) =>
      new Promise((resolve, reject) => {
        tokenAsked.resolve(options.signal);
        answer = () => resolve({ kind: 'signed-out' });
        options.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        });
      }),
  });
  const client = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(client);
  await client.subscribe(['notifications'], () => undefined);
  const signal = await tokenAsked.promise;

  const stopping = poll?.close();
  poll = undefined;
  const endedByTheStop = signal?.aborted === true;
  answer();
  await stopping;

  expect(endedByTheStop).toBe(true);
  expect(cloud.calls).toEqual([]);
});

test('a round whose unread read fails after it read new notifications publishes nothing and keeps its mark, and the next round publishes those notifications once', async () => {
  feed.add(ACCOUNT, ...itemsOf(1, 1));
  await startPoll();
  const subscriber = await subscribe();
  const waiting = itemsOf(2, 2);
  feed.add(ACCOUNT, ...waiting);
  failNextUnreadRead = true;

  await nextRound(subscriber);
  const afterTheFailure = [...subscriber.messages];
  await nextRound(subscriber);
  await nextRound(subscriber);

  expect(afterTheFailure).toEqual([message([], 1)]);
  expect(subscriber.messages).toEqual([message([], 1), message(waiting.toReversed(), 3)]);
});

test('a round whose publish reaches nobody keeps its mark, and the next round delivers those notifications once', async () => {
  feed.add(ACCOUNT, ...itemsOf(1, 1));
  await startPoll();
  const subscriber = await subscribe();
  const waiting = itemsOf(2, 2);
  feed.add(ACCOUNT, ...waiting);

  publishReachesNobody = true;
  await nextRound(subscriber);
  publishReachesNobody = false;
  const afterTheUnreachedRound = [...subscriber.messages];
  await nextRound(subscriber);
  await nextRound(subscriber);

  expect(afterTheUnreachedRound).toEqual([message([], 1)]);
  expect(subscriber.messages).toEqual([message([], 1), message(waiting.toReversed(), 3)]);
});

test.each([
  [FEED_DATE, SERVER_TIME],
  ['not a date', null],
  [null, null],
] as const)('the server’s time read from a Date header of %j is %j', (date, expected) => {
  expect(serverTimeOf(date)).toBe(expected);
});

test('a position file that cannot be read is logged once with its reason, and the account’s next round reads from now, so nothing recorded before it is published', async () => {
  mkdirSync(hostHome.paths.dataDir, { recursive: true });
  writeFileSync(positionsPath(), '{"positions":');
  feed.add(ACCOUNT, ...itemsOf(1, 2));
  await startPoll();

  const subscriber = await subscribe();
  await delivered(subscriber);

  expect(logged).toEqual([expect.stringContaining('(SyntaxError)')]);
  expect(subscriber.messages).toEqual([message([], 2)]);
});

test('a position an older build stored, a cursor of the removed feed, reads as no mark: the account’s first round publishes nothing of what was there and records the newest it read, and the next round publishes what arrived after it', async () => {
  mkdirSync(hostHome.paths.dataDir, { recursive: true });
  writeFileSync(
    positionsPath(),
    JSON.stringify({ positions: { [cloud.origin]: { [ACCOUNT]: 'at-2' } } }),
  );
  const newest = notificationOf(ACCOUNT, 2);
  feed.add(ACCOUNT, notificationOf(ACCOUNT, 1), newest);
  await startPoll();

  const subscriber = await subscribe();
  const storedAfterTheFirstRound: unknown = JSON.parse(readFileSync(positionsPath(), 'utf8'));
  const arrived = itemsOf(3, 1);
  feed.add(ACCOUNT, ...arrived);
  await nextRound(subscriber);

  expect(logged).toEqual([]);
  expect(subscriber.messages).toEqual([message([], 2), message(arrived, 3)]);
  expect(storedAfterTheFirstRound).toEqual({
    positions: {
      [cloud.origin]: { [ACCOUNT]: { at: Date.parse(newest.updatedAt), ids: [newest.id] } },
    },
  });
});

describe('the notification feed these tests read', () => {
  test.each(recorded.answers)(
    'answers "$name" as the server recorded it',
    async ({ path, status, body }) => {
      const every = recorded.answers.find((answer) => answer.name === 'every notification');
      if (every === undefined || !('items' in every.body))
        throw new Error('the recorded answers hold no "every notification" answer to seed from');
      const replayed = createNotificationFeed(() => recorded.reader);
      replayed.add(recorded.reader, ...(every.body.items as FeedNotification[]).toReversed());
      cloud.answerApi((call, reply) => {
        if (!replayed.answer(call, reply)) reply.send(404, '{}');
      });

      const response = await fetch(`${cloud.origin}${path}`, {
        headers: { authorization: 'Bearer recorded-reader' },
      });

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
    },
  );
});
