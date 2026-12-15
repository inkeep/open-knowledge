import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import type { NotificationsTopicEvent } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import {
  type CloudStandIn,
  type StandInAccount,
  startCloudStandIn,
} from '../endpoint/cloud-stand-in.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import {
  createNotificationFeed,
  type FeedNotification,
  type NotificationFeed,
  notificationOf,
} from './notification-feed.test-helper.ts';

const keychain = vi.hoisted(() => ({ vault: new Map<string, string>() }));

const browser = vi.hoisted(() => ({
  visit: undefined as ((authorizeUrl: string) => Promise<void>) | undefined,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}\0${account}`;
    }
    getPassword() {
      return keychain.vault.get(this.key) ?? null;
    }
    setPassword(value: string) {
      keychain.vault.set(this.key, value);
    }
    deletePassword() {
      return keychain.vault.delete(this.key);
    }
  },
  findCredentialsAsync: async (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => ({ account: key.slice(service.length + 1) })),
}));

vi.mock('../../native/native-config-static.ts', () => ({
  listKeyringAccounts: (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => key.slice(service.length + 1)),
}));

vi.mock('../../commands/browser.ts', () => ({
  launchCloudLoginUrl: (url: string, done: (error: Error | null) => void) => {
    done(null);
    void browser.visit?.(url);
  },
}));

const { runBackgroundHost } = await import('../host/run-host.ts');
const { connectControlSocket, NotificationsTopicEventSchema, relayMethod } = await import(
  '@inkeep/openknowledge-core/server'
);

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;

const FIRST: StandInAccount = { accountId: 'usr_pollsessionone', email: 'one@example.com' };
const SECOND: StandInAccount = { accountId: 'usr_pollsessiontwo', email: 'two@example.com' };
const SERVER_TIME = '2026-11-14T06:00:00.000Z';

const notificationsOf = (accountId: string, from: number, count: number) =>
  Array.from({ length: count }, (_, index) => notificationOf(accountId, from + index));
const ROUND_WAIT = { timeout: 15_000 };

let hostHome: HostHome;
let cloud: CloudStandIn;
let feed: NotificationFeed;
let host: Host | undefined;
let clients: Client[];

beforeEach(async () => {
  hostHome = createHostHome();
  clients = [];
  keychain.vault.clear();
  cloud = await startCloudStandIn(FIRST);
  feed = createNotificationFeed((token) => cloud.accountOf(token));
  cloud.answerApi((call, reply) => {
    if (!feed.answer(call, reply)) reply.send(404, '{}');
  });
  browser.visit = async (authorizeUrl) => {
    await fetch(cloud.authorize(authorizeUrl));
  };
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
  vi.stubEnv('OK_CLOUD_ORIGIN', cloud.origin);
  vi.stubEnv('OK_CLOUD_ISSUER', cloud.issuer);
});

afterEach(async () => {
  await stopHost();
  await cloud.down();
  browser.visit = undefined;
  vi.unstubAllEnvs();
  hostHome.remove();
});

async function stopHost(): Promise<void> {
  for (const client of clients.splice(0)) client.close();
  await host?.stop('stop');
  host = undefined;
}

async function startHost() {
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const control = await connect();
  const frontDoor = createRemoteAccountAuth(
    relayMethod((kind, params) => control.request(kind, params), 'front-door'),
  );
  return {
    signIn: () => frontDoor.ensure(cloud.origin, { interactive: true }),
    signOut: () => frontDoor.signOut(cloud.origin),
    subscribe: async () => {
      const client = await connect();
      const messages: NotificationsTopicEvent[] = [];
      await client.subscribe(['notifications'], (topic, event) => {
        if (topic === 'notifications') messages.push(NotificationsTopicEventSchema.parse(event));
      });
      return messages;
    },
  };
}

async function connect(): Promise<Client> {
  if (host === undefined) throw new Error('the host did not start');
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(client);
  return client;
}

const message = (accountId: string, items: readonly FeedNotification[], unread: number) => ({
  kind: 'update',
  cloudOrigin: cloud.origin,
  accountId,
  serverTime: SERVER_TIME,
  items,
  unread,
});

test('a round in flight when its account signs out publishes nothing, and after another account signs in nothing of the first is published under it and its own first round starts from now', async () => {
  feed.add(FIRST.accountId, ...notificationsOf(FIRST.accountId, 1, 2));
  feed.add(SECOND.accountId, ...notificationsOf(SECOND.accountId, 1, 9));
  const app = await startHost();
  await app.signIn();
  const first = await app.subscribe();
  await vi.waitFor(() => expect(first).toHaveLength(1), ROUND_WAIT);
  feed.add(FIRST.accountId, ...notificationsOf(FIRST.accountId, 3, 2));
  const held = feed.holdNext('arrivals');

  const second = await app.subscribe();
  const release = await held;
  await app.signOut();
  release();
  cloud.signInAs(SECOND);
  await app.signIn();
  const third = await app.subscribe();
  await vi.waitFor(() => expect(third).toHaveLength(1), ROUND_WAIT);
  await vi.waitFor(() => expect(first).toHaveLength(2), ROUND_WAIT);

  expect(first).toEqual([message(FIRST.accountId, [], 2), message(SECOND.accountId, [], 9)]);
  expect(second).toEqual([message(SECOND.accountId, [], 9)]);
  expect(third).toEqual([message(SECOND.accountId, [], 9)]);
  expect(
    feed.calls.filter(({ read }) => read === 'arrivals').map(({ accountId }) => accountId),
  ).toEqual([FIRST.accountId, FIRST.accountId, SECOND.accountId]);
}, 60_000);

test('after a restart of the background process, the first round after a subscribe reads from the position stored before it, so what arrived while it was down is published and nothing is published twice', async () => {
  feed.add(FIRST.accountId, notificationOf(FIRST.accountId, 1));
  const before = await startHost();
  await before.signIn();
  const watching = await before.subscribe();
  await vi.waitFor(() => expect(watching).toHaveLength(1), ROUND_WAIT);
  const seenBefore = notificationOf(FIRST.accountId, 2);
  feed.add(FIRST.accountId, seenBefore);
  await before.subscribe();
  await vi.waitFor(() => expect(watching).toHaveLength(2), ROUND_WAIT);
  await stopHost();
  const whileDown = notificationOf(FIRST.accountId, 3);
  feed.add(FIRST.accountId, whileDown);

  const after = await startHost();
  const afterRestart = await after.subscribe();
  await vi.waitFor(() => expect(afterRestart).toHaveLength(1), ROUND_WAIT);

  expect(watching).toEqual([
    message(FIRST.accountId, [], 1),
    message(FIRST.accountId, [seenBefore], 2),
  ]);
  expect(afterRestart).toEqual([message(FIRST.accountId, [whileDown], 3)]);
}, 60_000);
