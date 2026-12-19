import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalMySettingsSchema,
  LocalSettingsThemeListSchema,
} from '@inkeep/openknowledge-core/local-api';
import { ACCOUNT_SETTINGS, createSettingsService } from '@inkeep/openknowledge-core/settings';
import { BRAIN_INVALID_TOKEN_CHALLENGE } from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { savedThemesDir } from '../../../../server/src/saved-themes-store.ts';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import {
  type AccountSettingsInTheCloud,
  accountSettingsInTheCloud,
} from './cloud-settings.test-helper.ts';
import {
  type CloudCall,
  type CloudReply,
  type CloudStandIn,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import { savedThemesInTheCloud } from './cloud-themes.test-helper.ts';
import {
  changeMySettings,
  mySettingsOf,
  openSettingsStream,
  readMySettings,
  type SettingsStream,
} from './me-settings.test-helper.ts';
import { openPageSession, type PageSession } from './page-stand-in.test-helper.ts';
import {
  type SavedThemesUnderTest,
  savedThemesThroughTheEndpoint,
  themeInput,
} from './saved-themes-scenarios.test-helper.ts';
import * as settingsWatch from './settings-file-watch.ts';

const keychain = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  reads: 'working' as 'working' | 'failing',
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
  accountSettingsCopyPath,
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  relayMethod,
  SettingsTopicEventSchema,
} = await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;

const FIRST = { accountId: 'usr_mesettingsfirst', email: 'first@example.com' };
const SECOND = { accountId: 'usr_mesettingssecond', email: 'second@example.com' };

let hostHome: HostHome;
let cloud: CloudStandIn;
let settingsOf: Map<string, AccountSettingsInTheCloud>;
let host: Host | undefined;
let clients: Client[];
let sessions: PageSession[];
let streams: SettingsStream[];

function inTheCloudFor(call: CloudCall): AccountSettingsInTheCloud | undefined {
  const bearer = String(call.headers.authorization ?? '').replace(/^Bearer /, '');
  const accountId = cloud.accountOf(bearer);
  return accountId === undefined ? undefined : settingsOf.get(accountId);
}

function answerSettings(call: CloudCall, reply: CloudReply): void {
  const inTheCloud = inTheCloudFor(call);
  if (inTheCloud === undefined) reply.send(404, '{}');
  else void inTheCloud.answer(call, reply);
}

beforeEach(async () => {
  hostHome = createHostHome();
  clients = [];
  sessions = [];
  streams = [];
  keychain.vault.clear();
  keychain.reads = 'working';
  cloud = await startCloudStandIn(FIRST);
  settingsOf = new Map([
    [FIRST.accountId, accountSettingsInTheCloud({}, savedThemesInTheCloud(FIRST.accountId))],
    [SECOND.accountId, accountSettingsInTheCloud({}, savedThemesInTheCloud(SECOND.accountId))],
  ]);
  cloud.answerApi(answerSettings);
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
  const frontDoor = createRemoteAccountAuth(
    relayMethod((kind, params) => control.request(kind, params), 'front-door'),
  );
  return {
    page,
    frontDoor,
    stream: async () => {
      const opened = await openSettingsStream(endpoint);
      streams.push(opened);
      return opened;
    },
    topic: async () => {
      const heard: unknown[] = [];
      const waiting = new Set<() => void>();
      await control.subscribe(['settings'], (topic, event) => {
        if (topic !== 'settings') return;
        heard.push(SettingsTopicEventSchema.parse(event));
        for (const each of waiting) each();
      });
      return {
        heard,
        next: () =>
          new Promise<void>((resolve) => {
            const once = () => {
              waiting.delete(once);
              resolve();
            };
            waiting.add(once);
          }),
      };
    },
  };
}

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

function settingsFile(): string {
  return join(hostHome.paths.stateRoot, 'settings.yml');
}

function copyFile(): string {
  return accountSettingsCopyPath(hostHome.paths);
}

function theCloudOf(accountId: string): AccountSettingsInTheCloud {
  const found = settingsOf.get(accountId);
  if (found === undefined) throw new Error(`no settings for ${accountId}`);
  return found;
}

async function setInTheAccount(accountId: string, set: Record<string, unknown>): Promise<void> {
  await createSettingsService({
    settings: ACCOUNT_SETTINGS,
    store: theCloudOf(accountId).store,
  }).change({ set });
}

test('signed out a change lands in this computer’s file under the home the process was given; signed in the first read answers the account’s values; signed out again this computer answers its own values, which no longer hold that choice, the copy is gone, and the stream and the control topic both hear settings', async () => {
  await setInTheAccount(FIRST.accountId, { 'appearance.theme': 'light' });
  const app = await startHost();
  const topic = await app.topic();
  const settingsStream = await app.stream();

  const changedHeard = settingsStream.next();
  const changedOnTopic = topic.next();
  expect(
    (await changeMySettings(app.page, JSON.stringify({ set: { 'appearance.theme': 'dark' } })))
      .status,
  ).toBe(200);
  await changedHeard;
  await changedOnTopic;
  expect(topic.heard).toContainEqual({ kind: 'changed' });
  expect(readFileSync(settingsFile(), 'utf8')).toMatch(/appearance:\n {2}theme: dark/);

  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  expect((await mySettingsOf(app.page)).settings['appearance.theme']?.value).toBe('light');
  expect(existsSync(copyFile())).toBe(true);

  const signedOutHeard = settingsStream.next();
  await app.frontDoor.signOut(cloud.origin);
  await signedOutHeard;
  await until(() => expect(existsSync(copyFile())).toBe(false));
  expect((await mySettingsOf(app.page)).settings['appearance.theme']).toMatchObject({
    source: 'default',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
}, 60_000);

test('a renewal the issuer refuses ends the session: settings is sent, the copy is gone and a read answers this computer’s values', async () => {
  await setInTheAccount(FIRST.accountId, { 'editor.wordWrap': true });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  expect((await mySettingsOf(app.page)).settings['editor.wordWrap']?.value).toBe(true);
  const heard = (await app.stream()).next();

  cloud.refuseRenewals();
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(false);
  await heard;

  await until(() => expect(existsSync(copyFile())).toBe(false));
  expect((await mySettingsOf(app.page)).settings['editor.wordWrap']?.source).toBe('default');
}, 60_000);

test('a second account signed in on this computer never reads the first account’s values', async () => {
  await setInTheAccount(FIRST.accountId, { 'appearance.colorThemeDark': 'dracula' });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  expect((await mySettingsOf(app.page)).settings['appearance.colorThemeDark']?.value).toBe(
    'dracula',
  );

  await app.frontDoor.signOut(cloud.origin);
  cloud.signInAs(SECOND);
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  const second = await mySettingsOf(app.page);

  expect(second.settings['appearance.colorThemeDark']?.source).toBe('default');
  const copy = JSON.parse(readFileSync(copyFile(), 'utf8')) as { readonly accountId: string };
  expect(copy.accountId).toBe(SECOND.accountId);
}, 60_000);

test('a copy left on disk with nobody signed in is removed when the background process starts, and a read answers this computer’s values', async () => {
  await setInTheAccount(FIRST.accountId, { 'appearance.theme': 'dark' });
  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  await mySettingsOf(signingIn.page);
  const left = copyFile();
  expect(existsSync(left)).toBe(true);
  await stopHost();
  keychain.vault.clear();

  const app = await startHost();

  await until(() => expect(existsSync(left)).toBe(false));
  expect((await mySettingsOf(app.page)).settings['appearance.theme']?.source).toBe('default');
}, 60_000);

test('while the saved sign-in cannot be read, a read answers the copy with every entry not changeable, or cloud-unreachable with no copy', async () => {
  await setInTheAccount(FIRST.accountId, { 'editor.previewTabs': false });
  const signingIn = await startHost();
  await signingIn.frontDoor.ensure(cloud.origin, { interactive: true });
  await mySettingsOf(signingIn.page);
  await stopHost();

  keychain.reads = 'failing';
  const locked = await startHost();
  const withCopy = await mySettingsOf(locked.page);
  expect(withCopy.cloudUnreachable).toBeDefined();
  expect(withCopy.settings['editor.previewTabs']).toEqual({
    value: false,
    source: 'chosen',
    capabilities: { change: { allowed: false, reasons: ['cloud_unreachable'] } },
  });
  await stopHost();

  rmSync(copyFile(), { force: true });
  const noCopy = await startHost();
  const answer = await readMySettings(noCopy.page);
  expect(answer.status).toBe(503);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
}, 60_000);

test('when the sign-in ends while a read waits for the account, the read answers this computer’s values', async () => {
  writeFileSync(settingsFile(), 'appearance:\n  theme: dark\n');
  const held: { call: CloudCall; reply: CloudReply }[] = [];
  cloud.answerApi((call, reply) => {
    if (call.method === 'GET' && held.length === 0) held.push({ call, reply });
    else answerSettings(call, reply);
  });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });

  const waiting = app.page.open({ path: '/v1/local/me/settings' });
  await until(() => expect(held).toHaveLength(1));
  await app.frontDoor.signOut(cloud.origin);
  const [first] = held;
  if (first !== undefined) answerSettings(first.call, first.reply);

  const head = await waiting.head;
  const outcome = await waiting.outcome;
  expect(Number(head[':status'])).toBe(200);
  expect(outcome.kind).toBe('ended');
  const settings = JSON.parse(outcome.kind === 'ended' ? outcome.body.toString('utf8') : '{}');
  expect(settings.settings['appearance.theme']).toEqual({
    value: 'dark',
    source: 'chosen',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
}, 60_000);

test('a choice saved after signing out survives the pending sign-in pass', async () => {
  writeFileSync(settingsFile(), 'appearance:\n  language: fr\n');
  await setInTheAccount(FIRST.accountId, { 'appearance.language': 'en' });
  const app = await startHost();
  const themes = savedThemesThroughTheEndpoint(app.page);
  const folder = savedThemesDir(hostHome.home);
  expect((await themes.create(themeInput('Harbour Dusk'))).status).toBe(201);

  const inTheCloud = theCloudOf(FIRST.accountId);
  const held: { call: CloudCall; reply: CloudReply }[] = [];
  cloud.answerApi((call, reply) => {
    if (inTheCloud.isRead(call) && cloud.calls.filter(inTheCloud.isRead).length === 2)
      held.push({ call, reply });
    else answerSettings(call, reply);
  });
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);

  const waiting = app.page.open({ path: '/v1/local/me/settings' });
  await until(() => expect(held).toHaveLength(1));
  const [afterThemes] = held;
  if (afterThemes === undefined)
    throw new Error('the settings read after the theme move did not arrive');
  let closedBeforeAnswered = false;
  void afterThemes.call.closedBeforeAnswered.then(() => {
    closedBeforeAnswered = true;
  });
  try {
    await app.frontDoor.signOut(cloud.origin);
    expect(await app.frontDoor.accountStatus(cloud.origin)).toBe('signed-out');
    expect(
      (await changeMySettings(app.page, JSON.stringify({ set: { 'appearance.language': 'es' } })))
        .status,
    ).toBe(200);
    expect(readFileSync(settingsFile(), 'utf8')).toMatch(/appearance:\n {2}language: es/);
  } finally {
    await inTheCloud.answer(afterThemes.call, afterThemes.reply);
  }

  const head = await waiting.head;
  const outcome = await waiting.outcome;
  expect(closedBeforeAnswered).toBe(false);
  expect(Number(head[':status'])).toBe(200);
  if (outcome.kind !== 'ended') throw new Error(`the read failed (${outcome.code})`);
  const answer = LocalMySettingsSchema.parse(JSON.parse(outcome.body.toString('utf8')));
  expect(answer.settings['appearance.language']?.value).toBe('es');
  expect(readFileSync(settingsFile(), 'utf8')).toMatch(/appearance:\n {2}language: es/);
  expect((await mySettingsOf(app.page)).settings['appearance.language']).toMatchObject({
    value: 'es',
    source: 'chosen',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
  expect(readdirSync(folder)).toEqual(['harbour-dusk.yaml']);
  expect(existsSync(copyFile())).toBe(false);
}, 60_000);

test('when the sign-in ends while a change waits for the first read of the account, the change answers signed-out, is never sent and leaves this computer’s file as it was', async () => {
  const mine = 'appearance:\n  theme: dark\n';
  writeFileSync(settingsFile(), mine);
  const held: { call: CloudCall; reply: CloudReply }[] = [];
  const sentChanges: CloudCall[] = [];
  cloud.answerApi((call, reply) => {
    if (call.method === 'PATCH') sentChanges.push(call);
    if (call.method === 'GET' && held.length === 0) held.push({ call, reply });
    else answerSettings(call, reply);
  });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });

  const waiting = changeMySettings(
    app.page,
    JSON.stringify({ set: { 'appearance.theme': 'light' } }),
  );
  await until(() => expect(held).toHaveLength(1));
  await app.frontDoor.signOut(cloud.origin);
  const [first] = held;
  if (first !== undefined) answerSettings(first.call, first.reply);

  const answer = await waiting;
  expect(answer.status).toBe(401);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('signed_out');
  expect(sentChanges).toEqual([]);
  expect(readFileSync(settingsFile(), 'utf8')).toBe(mine);
}, 60_000);

test('when another account’s sign-in replaces the one a change was made under while it waits for the first read, the change answers signed-out and is never sent', async () => {
  const mine = 'appearance:\n  theme: dark\n';
  writeFileSync(settingsFile(), mine);
  const held: { call: CloudCall; reply: CloudReply }[] = [];
  const sentChanges: CloudCall[] = [];
  cloud.answerApi((call, reply) => {
    if (call.method === 'PATCH') sentChanges.push(call);
    if (call.method === 'GET' && held.length === 0) held.push({ call, reply });
    else answerSettings(call, reply);
  });
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });

  const waiting = changeMySettings(
    app.page,
    JSON.stringify({ set: { 'appearance.theme': 'light' } }),
  );
  await until(() => expect(held).toHaveLength(1));
  await app.frontDoor.signOut(cloud.origin);
  cloud.signInAs(SECOND);
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  const [first] = held;
  if (first !== undefined) answerSettings(first.call, first.reply);

  const answer = await waiting;
  expect(answer.status).toBe(401);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('signed_out');
  expect(sentChanges).toEqual([]);
  expect(readFileSync(settingsFile(), 'utf8')).toBe(mine);
}, 60_000);

test('a change whose sign-in the Cloud ends while it is sent answers signed-out and is not applied to this computer’s file', async () => {
  writeFileSync(settingsFile(), 'appearance:\n  theme: light\n');
  const app = await startHost();
  await app.frontDoor.ensure(cloud.origin, { interactive: true });
  await mySettingsOf(app.page);
  const beforeTheChange = readFileSync(settingsFile(), 'utf8');
  cloud.answerApi((call, reply) => {
    if (theCloudOf(FIRST.accountId).isChange(call))
      reply.send(401, '{}', {
        'content-type': 'application/json',
        'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
      });
    else answerSettings(call, reply);
  });

  const answer = await changeMySettings(
    app.page,
    JSON.stringify({ set: { 'appearance.theme': 'dark' } }),
  );

  expect(answer.status).toBe(401);
  expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('signed_out');
  expect(readFileSync(settingsFile(), 'utf8')).toBe(beforeTheChange);
}, 60_000);

test('signed out themes move to the account and signed out again only themes left on this computer return', async () => {
  settingsOf.set(
    FIRST.accountId,
    accountSettingsInTheCloud({}, savedThemesInTheCloud(FIRST.accountId)),
  );
  const app = await startHost();
  const themes = savedThemesThroughTheEndpoint(app.page);
  const folder = savedThemesDir(hostHome.home);

  expect((await themes.create(themeInput('Kept Here'))).status).toBe(201);
  expect(readdirSync(folder)).toEqual(['kept-here.yaml']);

  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  const created = await themes.create(themeInput('In The Account'));
  expect(created.status).toBe(201);
  expect((await themes.list()).json).toMatchObject({
    items: expect.arrayContaining([
      created.json,
      expect.objectContaining({ id: 'saved-kept-here' }),
    ]),
    unusable: [],
    nextCursor: null,
  });
  expect(readdirSync(folder)).toEqual([]);

  await app.frontDoor.signOut(cloud.origin);
  await until(async () =>
    expect((await themes.list()).json).toEqual({ items: [], unusable: [], nextCursor: null }),
  );
}, 60_000);

async function listedTheme(themes: SavedThemesUnderTest, id: string) {
  const theme = LocalSettingsThemeListSchema.parse((await themes.list()).json).items.find(
    (each) => each.id === id,
  );
  if (theme === undefined) throw new Error(`the account lists no theme ${id}`);
  return theme;
}

test('a theme made on this computer moves at sign-in and is not sent again after the account deletes it', async () => {
  const app = await startHost();
  const themes = savedThemesThroughTheEndpoint(app.page);
  const folder = savedThemesDir(hostHome.home);

  expect((await themes.create(themeInput('Local Lagoon'))).status).toBe(201);
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  expect((await themes.list()).json).toMatchObject({
    items: [{ id: 'saved-local-lagoon', scheme: { name: 'Local Lagoon' } }],
  });
  expect(readdirSync(folder)).toEqual([]);

  const { etag } = await listedTheme(themes, 'saved-local-lagoon');
  expect((await themes.delete('saved-local-lagoon', etag)).status).toBe(200);

  await app.frontDoor.signOut(cloud.origin);
  await until(async () =>
    expect((await themes.list()).json).toEqual({ items: [], unusable: [], nextCursor: null }),
  );

  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  expect((await themes.list()).json).toEqual({ items: [], unusable: [], nextCursor: null });
  expect(readdirSync(folder)).toEqual([]);
}, 60_000);

test('a theme moved to one account is not sent to a second account on the same computer', async () => {
  const app = await startHost();
  const themes = savedThemesThroughTheEndpoint(app.page);
  const folder = savedThemesDir(hostHome.home);

  expect((await themes.create(themeInput('Shared Computer'))).status).toBe(201);
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);
  expect((await themes.list()).json).toMatchObject({
    items: [{ id: 'saved-shared-computer' }],
  });
  expect(readdirSync(folder)).toEqual([]);

  await app.frontDoor.signOut(cloud.origin);
  const callsBeforeSecond = cloud.calls.length;
  cloud.signInAs(SECOND);
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: true })).resolves.toBe(true);

  expect((await themes.list()).json).toEqual({ items: [], unusable: [], nextCursor: null });
  expect(
    cloud.calls
      .slice(callsBeforeSecond)
      .filter((call) => call.method === 'POST' && call.target.endsWith('/settings/themes')),
  ).toEqual([]);
}, 60_000);

test('one settings file watch tells the window and the control client to read again', async ({
  onTestFinished,
}) => {
  const watch = vi.spyOn(settingsWatch, 'watchSettingsFile');
  onTestFinished(() => watch.mockRestore());
  const app = await startHost();
  expect(watch.mock.calls.map(([path]) => path)).toEqual([settingsFile()]);
  const stream = await app.stream();
  const topic = await app.topic();
  const heard = Promise.all([stream.next(), topic.next()]);
  const [registration] = watch.mock.calls;
  if (!registration) throw new Error('the settings file watch did not start');
  registration[1]();
  await heard;
  expect(topic.heard).toContainEqual({ kind: 'changed' });
});

test('an outside edit signals the window and the control client after the file changes', async () => {
  const app = await startHost();
  const stream = await app.stream();
  const topic = await app.topic();
  const heard = Promise.all([stream.next(), topic.next()]);
  writeFileSync(settingsFile(), 'appearance:\n  language: fr\n');
  await heard;
  expect(topic.heard).toContainEqual({ kind: 'changed' });
  expect((await mySettingsOf(app.page)).settings['appearance.language']?.value).toBe('fr');
});
