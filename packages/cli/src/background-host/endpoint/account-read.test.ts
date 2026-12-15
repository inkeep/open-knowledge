import { open } from 'node:fs/promises';
import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_STATE_HEADER,
  type LocalAccount,
  LocalAccountSchema,
} from '@inkeep/openknowledge-core/local-api';
import type { MenuBarReply } from '@inkeep/openknowledge-core/server';
import { SYNC_RED_AFTER_MS } from '@inkeep/openknowledge-core/sync-tone';
import { tracedAtomicFs } from '@inkeep/openknowledge-server/fs-traced';
import { BRAIN_INVALID_TOKEN_CHALLENGE } from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type WebSocket from 'ws';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { type CloudStandIn, startCloudStandIn } from './cloud-stand-in.test-helper.ts';
import { BRAIN_SETTING, brainSettingsRequest, LOCAL_KEY } from './device-settings.test-helper.ts';
import {
  openPageSession,
  openPageSocket,
  type PageSession,
  type StandInRequest,
} from './page-stand-in.test-helper.ts';

vi.mock('@inkeep/openknowledge-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core')>()),
  DEVICE_BRAIN_SETTINGS: [(await import('./device-settings.test-helper.ts')).BRAIN_SETTING],
}));

const keychain = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  reads: 'working' as 'working' | 'failing',
  writes: 'working' as 'working' | 'failing',
}));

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
      if (keychain.reads === 'failing') throw new Error('the keyring is locked');
      return keychain.vault.get(this.key) ?? null;
    }
    setPassword(value: string) {
      if (keychain.writes === 'failing') throw new Error('the keyring is locked');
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
const {
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  relayMethod,
  thisComputersSettingsFile,
} = await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;

const ACCOUNT = { accountId: 'usr_endpointacct', email: 'person@example.com' };
const OTHER_ACCOUNT = { accountId: 'usr_otheraccount', email: 'someone@example.com' };

interface EventStream {
  readonly socket: WebSocket;
  readonly types: string[];
  readonly heard: Set<() => void>;
}

let hostHome: HostHome;
let cloud: CloudStandIn;
let host: Host | undefined;
let clients: Client[];
let sessions: PageSession[];
let streams: EventStream[];

beforeEach(async () => {
  hostHome = createHostHome();
  clients = [];
  sessions = [];
  streams = [];
  keychain.vault.clear();
  keychain.reads = 'working';
  keychain.writes = 'working';
  cloud = await startCloudStandIn(ACCOUNT);
  browser.visit = async (authorizeUrl) => {
    await fetch(cloud.authorize(authorizeUrl));
  };
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
  vi.stubEnv('OK_CLOUD_ORIGIN', cloud.origin);
  vi.stubEnv('OK_CLOUD_ISSUER', `${cloud.origin}/auth`);
});

afterEach(async () => {
  await stopHost();
  await cloud.down();
  browser.visit = undefined;
  vi.unstubAllEnvs();
  hostHome.remove();
});

async function stopHost(): Promise<void> {
  for (const stream of streams.splice(0)) stream.socket.terminate();
  for (const session of sessions.splice(0)) await session.close();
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
  const control = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(control);
  const endpoint = LocalEndpointReplySchema.parse(
    await control.request(LOCAL_ENDPOINT_REQUEST, {}),
  );
  const page = await openPageSession(endpoint);
  sessions.push(page);
  return {
    control,
    page,
    request: (request: StandInRequest) => page.request(request),
    accountMessages: async () => {
      const heard: Record<string, unknown>[] = [];
      await control.subscribe(['gateway'], (_topic, event) => {
        if (event.kind === 'account') heard.push(event);
      });
      return heard;
    },
    frontDoor: createRemoteAccountAuth(
      relayMethod((kind, params) => control.request(kind, params), 'front-door'),
    ),
    readAccount: () => page.request({ path: LOCAL_ACCOUNT_PATH }),
    account: async (): Promise<LocalAccount> => {
      const answer = await page.request({ path: LOCAL_ACCOUNT_PATH });
      expect(answer.status).toBe(200);
      return LocalAccountSchema.parse(JSON.parse(answer.body));
    },
    openEventStream: async (): Promise<EventStream> => {
      const opened = await openPageSocket(endpoint, { path: LOCAL_ENDPOINT_EVENTS_PATH });
      if (opened.kind !== 'open')
        throw new Error(`the event stream was refused (${opened.status})`);
      const stream: EventStream = { socket: opened.socket, types: [], heard: new Set() };
      opened.socket.on('message', (data) => {
        stream.types.push((JSON.parse(String(data)) as { type: string }).type);
        for (const listener of stream.heard) listener();
      });
      streams.push(stream);
      return stream;
    },
  };
}

const signedIn = (saved: boolean): LocalAccount => ({
  kind: 'signed_in',
  cloudOrigin: cloud.origin,
  accountId: ACCOUNT.accountId,
  email: ACCOUNT.email,
  saved,
});

async function heardAccount(stream: EventStream, count: number): Promise<void> {
  const accountEvents = () => stream.types.filter((type) => type === 'account').length;
  await new Promise<void>((resolve) => {
    const listener = () => {
      if (accountEvents() < count) return;
      stream.heard.delete(listener);
      resolve();
    };
    stream.heard.add(listener);
    listener();
  });
  expect(accountEvents()).toBe(count);
}

test('a page reads who is signed in, with the Cloud server, and every open stream hears a sign-in and a sign-out', async () => {
  const app = await startHost();
  const first = await app.openEventStream();
  const second = await app.openEventStream();

  const signedOut = await app.readAccount();
  expect(signedOut.headers['access-control-allow-origin']).toBe('ok-app://localhost');
  expect(signedOut.headers['cache-control']).toBe('no-store');
  expect(LocalAccountSchema.parse(JSON.parse(signedOut.body))).toEqual({
    kind: 'signed_out',
    cloudOrigin: cloud.origin,
  });

  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  await heardAccount(first, 1);
  await heardAccount(second, 1);
  expect(await app.account()).toEqual(signedIn(true));

  await app.frontDoor.signOut(cloud.origin);
  await heardAccount(first, 2);
  await heardAccount(second, 2);
  expect(await app.account()).toEqual({ kind: 'signed_out', cloudOrigin: cloud.origin });
}, 60_000);

const signedOut = (): LocalAccount => ({
  kind: 'signed_out',
  cloudOrigin: cloud.origin,
});

type App = Awaited<ReturnType<typeof startHost>>;

const refuseTokensTwice = () =>
  cloud.answerApi((call, reply) =>
    call.target.startsWith('/mcp')
      ? reply.send(404, '{}')
      : reply.send(401, '{"code":"UNAUTHORIZED","message":"Unauthorized","defined":false}', {
          'content-type': 'application/json',
          'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
        }),
  );

const ENDS: readonly (readonly [string, (app: App) => Promise<unknown>])[] = [
  [
    'a renewal the Cloud refuses',
    async (app) => {
      cloud.refuseRenewals();
      await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(false);
    },
  ],
  [
    'a renewal whose client the Cloud refuses',
    async (app) => {
      cloud.refuseRenewals('invalid_client');
      await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(false);
    },
  ],
  [
    'a token the Cloud refuses twice',
    async (app) => {
      refuseTokensTwice();
      expect((await app.request({ path: '/v1/me' })).headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe(
        'signed_out',
      );
    },
  ],
];

test.each(ENDS)(
  'a session ended by %s reaches every open stream and the control connection, and the read answers signed out',
  async (_end, end) => {
    const app = await startHost();
    await app.frontDoor.ensure(cloud.origin, { interactive: true });
    const first = await app.openEventStream();
    const second = await app.openEventStream();
    const heard = await app.accountMessages();
    expect(await app.account()).toEqual(signedIn(true));

    await end(app);

    await heardAccount(first, 1);
    await heardAccount(second, 1);
    await vi.waitFor(() =>
      expect(heard).toEqual([{ kind: 'account', origin: cloud.origin, signedIn: false }]),
    );
    expect(await app.account()).toEqual(signedOut());
  },
  60_000,
);

test('an ended session reads as signed out after an offline restart, and a new sign-in reads the new account', async () => {
  const ending = await startHost();
  await ending.frontDoor.ensure(cloud.origin, { interactive: true });
  cloud.refuseRenewals();
  await ending.frontDoor.ensure(cloud.origin, { interactive: false });
  await stopHost();
  await cloud.down();

  const offline = await startHost();
  expect(await offline.account()).toEqual(signedOut());
  await stopHost();
  await cloud.up();
  cloud.signInAs(OTHER_ACCOUNT);

  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  expect(await signingIn.account()).toMatchObject({
    kind: 'signed_in',
    accountId: OTHER_ACCOUNT.accountId,
  });
}, 60_000);

test('a renewal the Cloud refuses while the keyring refuses writes reads as signed out, also after a restart with the keyring working', async () => {
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  keychain.writes = 'failing';
  cloud.refuseRenewals();

  await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).rejects.toThrow(
    'the keyring is locked',
  );

  expect(await app.account()).toEqual(signedOut());
  await stopHost();
  keychain.writes = 'working';
  const restarted = await startHost();
  expect(await restarted.account()).toEqual(signedOut());
}, 60_000);

test('a renewal the Cloud refuses reads as signed out while its revocation gets no answer, and after an offline restart', async () => {
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  cloud.leaveRevocationsUnanswered();
  cloud.refuseRenewals();

  const ending = app.frontDoor.ensure(cloud.origin, { interactive: false });
  await vi.waitFor(() => expect(cloud.revoked).toHaveLength(1));

  expect(await app.account()).toEqual(signedOut());
  await cloud.down();
  await expect(ending).rejects.toMatchObject({ code: 'cloud-unreachable' });
  await stopHost();
  const restarted = await startHost();
  expect(await restarted.account()).toEqual(signedOut());
}, 60_000);

test('after a session ends the menu view says so at once, and the menu bar asks to sign in once it has lasted', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  cloud.refuseRenewals();
  await app.frontDoor.ensure(cloud.origin, { interactive: false });

  await vi.waitFor(
    async () =>
      expect(await app.control.request('menu-view', { menuOpen: true })).toMatchObject({
        signedOut: true,
      }),
    { timeout: 10_000 },
  );
  const bar = async () =>
    ((await app.control.request('menu-bar', { menuOpen: true })) as MenuBarReply).layout.items;
  const problems = async () =>
    (await bar()).filter((item) => item.kind === 'project' && item.problem);
  expect(await problems()).toEqual([]);
  vi.setSystemTime(Date.now() + SYNC_RED_AFTER_MS);
  expect(await problems()).toEqual([
    expect.objectContaining({
      name: 'Sign In…',
      note: 'Signed out of Cloud',
      action: { kind: 'sign-in' },
    }),
  ]);
}, 60_000);

test('a sign-in the keyring could not take reads as not saved, and the renewal that saves it reaches every open stream', async () => {
  keychain.writes = 'failing';
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  expect(await app.account()).toEqual(signedIn(false));
  const first = await app.openEventStream();
  const second = await app.openEventStream();

  keychain.writes = 'working';
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(true);

  await heardAccount(first, 1);
  await heardAccount(second, 1);
  expect(await app.account()).toEqual(signedIn(true));
}, 60_000);

test('a saved sign-in reads as signed in without the Cloud, and as cloud-unreachable, never signed out, while its keyring cannot be read', async () => {
  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  keychain.reads = 'failing';
  expect(await signingIn.account()).toEqual(signedIn(true));
  await stopHost();
  keychain.reads = 'working';
  await cloud.down();

  const offline = await startHost();
  expect(await offline.account()).toEqual(signedIn(true));
  await stopHost();

  keychain.reads = 'failing';
  const locked = await startHost();
  const answer = await locked.readAccount();
  expect(answer.status).toBe(503);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
  expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
}, 60_000);

test('the control connection hears the account message for a sign-in, a change of saved alone and a sign-out, signed in until the read answers signed out', async () => {
  keychain.writes = 'failing';
  const app = await startHost();
  const heard = await app.accountMessages();
  const message = (signedIn: boolean) => ({ kind: 'account', origin: cloud.origin, signedIn });

  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  await vi.waitFor(() => expect(heard).toEqual([message(true)]));
  expect(await app.account()).toEqual(signedIn(false));

  keychain.writes = 'working';
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(true);
  await vi.waitFor(() => expect(heard).toEqual([message(true), message(true)]));
  expect(await app.account()).toEqual(signedIn(true));

  await app.frontDoor.signOut(cloud.origin);
  await vi.waitFor(() => expect(heard).toEqual([message(true), message(true), message(false)]));
}, 60_000);

test('the control connection hears the account message once a saved sign-in whose keyring could not be read can be read again', async () => {
  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  await stopHost();
  keychain.reads = 'failing';

  const locked = await startHost();
  const heard = await locked.accountMessages();
  expect((await locked.readAccount()).status).toBe(503);
  expect(heard).toEqual([]);

  keychain.reads = 'working';
  await expect(locked.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(true);
  await vi.waitFor(() =>
    expect(heard).toEqual([{ kind: 'account', origin: cloud.origin, signedIn: true }]),
  );
  expect(await locked.account()).toEqual(signedIn(true));
}, 60_000);

test('the control connection hears the account message as signed in when a sign-out the keyring refuses leaves a saved sign-in it cannot read', async () => {
  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  await stopHost();
  keychain.reads = 'failing';

  const locked = await startHost();
  const heard = await locked.accountMessages();
  await expect(locked.frontDoor.signOut(cloud.origin)).rejects.toThrow('the keyring is locked');

  await vi.waitFor(() =>
    expect(heard).toEqual([{ kind: 'account', origin: cloud.origin, signedIn: true }]),
  );
  const answer = await locked.readAccount();
  expect(answer.status).toBe(503);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
}, 60_000);

function brainChoices(app: App) {
  const cloudKey = `${encodeURIComponent(cloud.origin)}/b/${LOCAL_KEY.slice('local/'.length)}`;
  const expectValue = async (key: string, chosen: boolean) => {
    expect(await brainSettingsRequest(app.page, key)).toMatchObject({
      status: 200,
      json: {
        settings: {
          [BRAIN_SETTING.name]: { value: chosen, source: chosen ? 'chosen' : 'default' },
        },
      },
    });
  };
  return {
    chooseBoth: async () => {
      for (const key of [LOCAL_KEY, cloudKey]) {
        expect(
          (await brainSettingsRequest(app.page, key, { set: { [BRAIN_SETTING.name]: true } }))
            .status,
        ).toBe(200);
        await expectValue(key, true);
      }
    },
    expectBothChosen: async () => {
      await expectValue(cloudKey, true);
      await expectValue(LOCAL_KEY, true);
    },
    expectCloudForgotten: async () => {
      await vi.waitFor(() => expectValue(cloudKey, false));
      await expectValue(LOCAL_KEY, true);
    },
  };
}

test.each(['sign-out', 'refused renewal'])(
  'a saved %s forgets this server’s brain choices and keeps local brain choices',
  async (end) => {
    const app = await startHost();
    await app.frontDoor.ensure(cloud.origin, { interactive: true });
    const choices = brainChoices(app);
    await choices.chooseBoth();
    if (end === 'sign-out') {
      const settingsPath = thisComputersSettingsFile(hostHome.paths).path;
      const rename = tracedAtomicFs.rename;
      const readerOpened = Promise.withResolvers<void>();
      let heldReader = false;
      const replacement = vi
        .spyOn(tracedAtomicFs, 'rename')
        .mockImplementation(async (from, to) => {
          if (heldReader || to !== settingsPath) return rename(from, to);
          const reader = await open(to, 'r');
          heldReader = true;
          try {
            readerOpened.resolve();
            await rename(from, to);
          } finally {
            await reader.close();
          }
        });
      onTestFinished(() => {
        replacement.mockRestore();
      });
      await app.frontDoor.signOut(cloud.origin);
      await readerOpened.promise;
    } else {
      cloud.refuseRenewals();
      expect(await app.frontDoor.ensure(cloud.origin, { interactive: false })).toBe(false);
    }
    await choices.expectCloudForgotten();
  },
);

test('a failed sign-out keeps brain choices until recovery saves the end', async () => {
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  await brainChoices(app).chooseBoth();
  await stopHost();
  await cloud.down();
  const offline = await startHost();
  expect(await offline.account()).toEqual(signedIn(true));
  keychain.writes = 'failing';
  await expect(offline.frontDoor.signOut(cloud.origin)).rejects.toThrow('the keyring is locked');
  await stopHost();
  keychain.writes = 'working';
  const recovering = await startHost();
  const choices = brainChoices(recovering);
  await choices.expectBothChosen();
  await cloud.up();
  expect(await recovering.frontDoor.ensure(cloud.origin, { interactive: true })).toBe(true);
  await choices.expectCloudForgotten();
});

test('an unreadable saved account keeps the Cloud and local brain choices', async () => {
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  await brainChoices(app).chooseBoth();
  await stopHost();
  keychain.reads = 'failing';
  const locked = await startHost();
  await expect(locked.frontDoor.signOut(cloud.origin)).rejects.toThrow('the keyring is locked');
  expect((await locked.readAccount()).status).toBe(503);
  await stopHost();
  keychain.reads = 'working';
  await brainChoices(await startHost()).expectBothChosen();
});
