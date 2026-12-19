import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS, type LanguagePreference } from '@inkeep/openknowledge-core';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  APP_CHATS_REQUEST,
  APP_WINDOWS_REQUEST,
  type AppChat,
  type AppWindowEntry,
  BACKGROUND_COPY,
  type BackgroundHostPaths,
  type BrainServerReady,
  backgroundHostPaths,
  ControlError,
  type ControlHandler,
  DELETE_LOCAL_BRAIN_REQUEST,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  HOLD_REQUEST,
  LOCAL_ENDPOINT_REQUEST,
  type LocalEndpointValue,
  QUIT_WINDOWS_ASK,
  START_BRAIN_SERVER_REQUEST,
  type StartBrainServerRequest,
  serveControlSocket,
  serveMethodRelay,
  TRASH_BRAIN_FOLDER_ASK,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { PROTOCOL_VERSION, RUNTIME_VERSION, settingsFileStore } from '@inkeep/openknowledge-server';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createDeviceSettings } from '../../../../../cli/src/background-host/endpoint/device-settings.ts';
import { watchBackgroundRuns } from '../../brain-opening/background-runs.ts';
import { createStartWaits } from '../../brain-opening/start-waits.ts';
import { createDesktopPersonalSettings } from '../../desktop-personal-settings.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from '../../endpoint-client/endpoint-client.test-helper.ts';
import { createMainSettingsClient } from '../../endpoint-client/main-endpoint-client.ts';
import { moveItemToTrash } from '../../ipc-handlers.ts';
import { createLocalEndpointValue } from '../../local-endpoint/endpoint-value.ts';
import { applySpelling } from '../../spellcheck-languages.ts';
import { buildSpellcheckMenuTemplate } from '../../spellcheck-menu.ts';
import { BACKGROUND_START_TRIES, BACKGROUND_START_TRY_WINDOW_MS } from '../start-tries.ts';
import { startCloudBackgroundHost } from './app-host.ts';
import { createBrainServerClient } from './brain-server.ts';
import type { DetachedLaunchRequest } from './detached-launch.ts';
import {
  type AppLaunchTrigger,
  type BackgroundHostClientDeps,
  createBackgroundHostClient,
  createGatewayEventReader,
} from './host-client.ts';

test('a host account event reaches the app, and an unreadable gateway event is logged once per kind', () => {
  const accounts: unknown[] = [];
  const warnings: Record<string, unknown>[] = [];
  const read = createGatewayEventReader(
    { warn: (fields: Record<string, unknown>) => warnings.push(fields) },
    (event) => accounts.push(event),
  );

  read({ kind: 'account', origin: 'https://cloud.example', signedIn: true });
  read({ kind: 'account', origin: 'https://cloud.example' });
  read({ kind: 'account', origin: 'https://cloud.example', signedIn: 'yes' });
  read({ kind: 'presence', who: 'agent' });
  read({ kind: 'presence', who: 'agent' });
  read({});

  expect(accounts).toEqual([{ kind: 'account', origin: 'https://cloud.example', signedIn: true }]);
  expect(warnings).toEqual([
    { topic: 'gateway', kind: 'account', fields: ['signedIn'] },
    { topic: 'gateway', kind: 'presence', fields: ['kind', 'origin', 'signedIn'] },
    { topic: 'gateway', kind: '(none)', fields: ['kind', 'origin', 'signedIn'] },
  ]);
});

const request: StartBrainServerRequest = {
  mode: 'start-or-reuse',
  waiterId: 'window-1',
  target: { kind: 'folder', folder: '/work/notes' },
  serverOptions: { reactShellDistDir: '/app/renderer', terminalAuthAvailable: false },
};

const ready: BrainServerReady = {
  kind: 'ready',
  outcome: 'reused',
  storage: 'folder',
  folder: '/work/notes',
  lockDir: '/state/folders/abc/.openknowledge/local',
  projectId: null,
  server: {
    pid: 4242,
    port: 51234,
    url: 'http://127.0.0.1:51234',
    apiOrigin: 'http://127.0.0.1:51234',
    collabUrl: 'ws://127.0.0.1:51234/collab',
    startedAt: '2026-11-12T04:00:00.000Z',
    kind: 'interactive',
    channel: 'dev',
    capabilities: ['http', 'ws', 'ui'],
    runtimeVersion: '1.2.3',
    protocolVersion: 7,
  },
  waitedMs: 3,
};

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const noMeter = () => ({
  createCounter: () => ({ add: () => undefined }),
  createHistogram: () => ({ record: () => undefined }),
});

const GATEWAY_PORT = 24820;

let home: string;
let paths: BackgroundHostPaths;
let teardown: (() => Promise<void>)[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-hc-'));
  chmodSync(home, 0o700);
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.dev, home);
  ensurePrivateRunDir(paths);
  teardown = [];
});

afterEach(async () => {
  for (const step of teardown.reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

function brain(id: string): DeviceBrainId {
  const parsed = parseDeviceBrainId(id);
  if (parsed === undefined) throw new Error(`not a brain id: ${id}`);
  return parsed;
}

async function serveBackgroundProcess(
  handlers: Readonly<Record<string, ControlHandler>>,
  version = 'test',
  host: 'app' | 'cli' = 'app',
  proof: Record<string, unknown> = {},
) {
  const server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: GATEWAY_PORT, version, host, ...proof }),
    handlers: {
      'import-bindings': () => ({ imported: 0, carried: true }),
      'folder-states': () => [],
      'app-windows': () => null,
      ...handlers,
    },
  });
  teardown.push(() => server.close());
  writeProcessRecord({ host });
  return server;
}

function writeProcessRecord(
  state: { readonly draining?: true; readonly host?: 'app' | 'cli' } = {},
): void {
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      hostname: hostname(),
      worktreeRoot: paths.stateRoot,
      protocolVersion: PROTOCOL_VERSION,
      runtimeVersion: RUNTIME_VERSION,
      port: GATEWAY_PORT,
      url: `http://127.0.0.1:${GATEWAY_PORT}`,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
      ...state,
    }),
    { mode: 0o600 },
  );
}

async function endBackgroundProcess(
  server: Awaited<ReturnType<typeof serveBackgroundProcess>>,
): Promise<void> {
  rmSync(paths.discoveryPath, { force: true });
  await server.close();
}

function openingClient(
  launch: BackgroundHostClientDeps['launch'],
  answers: Partial<Parameters<typeof createBackgroundHostClient>[0]['answers']> = {},
  callbacks: Pick<
    BackgroundHostClientDeps,
    | 'onAccountChange'
    | 'onQuit'
    | 'appEnding'
    | 'now'
    | 'reconnectMs'
    | 'startWaitMs'
    | 'expectation'
    | 'mirrorBindings'
    | 'appBindings'
    | 'replaceOtherVersion'
    | 'logger'
  > & { version?: string } = {},
) {
  const host = createBackgroundHostClient({
    paths,
    version: 'test',
    launch,
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
      ...answers,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: silent,
    reconnectMs: 60_000,
    ...callbacks,
  });
  teardown.push(async () => host.close());
  const brainServers = createBrainServerClient({
    connect: () => host.connectForOpen(),
    logger: silent,
    meter: noMeter,
  });
  return { host, brainServers };
}

function observingWithin(task: { readonly timeout: number }) {
  const deadline = performance.now() + task.timeout;
  return () => {
    const timeout = Math.floor((deadline - performance.now()) / 2);
    expect(timeout, 'time left to observe the background process').toBeGreaterThan(0);
    return { timeout };
  };
}

function startingApp(
  options: Pick<BackgroundHostClientDeps, 'appEnding' | 'now' | 'reconnectMs' | 'startWaitMs'> & {
    readonly handlers?: Readonly<Record<string, ControlHandler>>;
    readonly holdStarts?: boolean;
    readonly startsComeUp?: boolean;
    readonly observe: () => { readonly timeout: number };
  },
) {
  const { handlers = {}, holdStarts = false, startsComeUp = true, observe, ...deps } = options;
  const launched: AppLaunchTrigger[] = [];
  const serving: Promise<Awaited<ReturnType<typeof serveBackgroundProcess>>>[] = [];
  const held: (() => void)[] = [];
  const { host, brainServers } = openingClient(
    (trigger) => {
      launched.push(trigger);
      if (!startsComeUp) return;
      const serve = () => serving.push(serveBackgroundProcess(handlers));
      if (holdStarts) held.push(serve);
      else serve();
    },
    {},
    deps,
  );
  const releaseStart = async () => {
    await vi.waitFor(
      () => expect(held, 'the app asked for no start that is held').not.toEqual([]),
      observe(),
    );
    held.shift()?.();
  };
  const end = async (announced?: string) => {
    const latest = serving.at(-1);
    assert.isDefined(latest, 'the app started no background process');
    const server = await latest;
    if (announced !== undefined) {
      const eventAfterStop = vi.fn();
      const unsubscribe = host.onPersonalSettingsChanged(eventAfterStop);
      try {
        server.publish('menu', { kind: 'stopping', reason: announced });
        server.publish('settings', { kind: 'changed' });
        await vi.waitFor(
          () => expect(eventAfterStop, 'stop delivered before host close').toHaveBeenCalled(),
          observe(),
        );
      } finally {
        unsubscribe();
      }
    }
    await endBackgroundProcess(server);
  };
  const restored = async (launches: number) => {
    await vi.waitFor(() => expect(launched).toHaveLength(launches), observe());
    await vi.waitFor(() => expect(host.status()).toBe('running'), observe());
  };
  return { host, brainServers, launched, end, restored, releaseStart, observe };
}

describe('the app’s own starts of the background process', () => {
  const START = Date.UTC(2026, 10, 26, 12);
  const neverUp = { startsComeUp: false, startWaitMs: 100, reconnectMs: 50, now: () => START };

  test('when the installed files start a newer process the app takes no hold and starts no other process', async () => {
    const actions: string[] = [];
    await serveBackgroundProcess(
      {
        [HOLD_REQUEST]: () => actions.push('hold'),
        drain: () => actions.push('drain'),
      },
      '0.90.0-cloud.28715',
    );
    rmSync(paths.discoveryPath);
    const { host } = openingClient(
      (trigger) => {
        actions.push(trigger);
        writeProcessRecord();
      },
      {},
      { version: '0.90.0-cloud.28705', replaceOtherVersion: true },
    );

    const attached = await host.attach();
    expect({ attached, actions }).toEqual({ attached: 'newer-host', actions: ['app'] });
  });

  test.for([
    { kind: 'app', version: '0.90.0-cloud.9' },
    { kind: 'cli', version: '0.90.0-cloud.11' },
  ] as const)(
    'the app replaces $kind $version once and leaves the newer app process that answers alone',
    async ({ kind, version }) => {
      const actions: string[] = [];
      const first = await serveBackgroundProcess(
        {
          drain: () => {
            actions.push('drain');
            setImmediate(() => void endBackgroundProcess(first));
          },
        },
        version,
        kind,
      );
      const { host } = openingClient(
        (trigger) => {
          actions.push(trigger);
          void serveBackgroundProcess(
            { [HOLD_REQUEST]: () => actions.push('hold'), drain: () => actions.push('drain') },
            '0.90.0-cloud.11',
          );
        },
        {},
        { version: '0.90.0-cloud.10', replaceOtherVersion: true },
      );

      const status = await host.attach();
      expect({ status, actions }).toEqual({ status: 'newer-host', actions: ['drain', 'app'] });
    },
  );

  test('a reconnect that finds a newer process cancels pending starts and later brain opens cannot start it again', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const actions: string[] = [];
    await serveBackgroundProcess(
      {
        drain: () => {
          actions.push('drain');
          throw new ControlError('failed', 'Unexpected drain');
        },
      },
      '1.0.1',
    );
    writeProcessRecord({ draining: true });
    const { host } = openingClient(
      (trigger) => {
        actions.push(trigger);
        writeProcessRecord();
      },
      {},
      { version: '1.0.0', replaceOtherVersion: true },
    );
    expect(await host.attach()).toBe('connecting');
    expect(vi.getTimerCount(), 'the start the app owes waits on its reconnect').toBe(1);
    writeProcessRecord();
    vi.advanceTimersToNextTimer();
    await host.ask('status', {});
    const reconnected = host.status();
    const reconnectsLeft = vi.getTimerCount();

    rmSync(paths.discoveryPath);
    vi.advanceTimersToNextTimer();
    const opened = await host.connectForOpen();
    expect({ reconnected, reconnectsLeft, opened, actions }).toMatchObject({
      reconnected: 'newer-host',
      reconnectsLeft: 0,
      opened: { kind: 'unavailable', status: 'newer-host' },
      actions: [],
    });
  });

  test('after it ends unexpectedly the app starts it again, three starts of its own in five minutes in all, then reports it could not start until Try again begins the three again', async ({
    task,
  }) => {
    const app = startingApp({ now: () => START, observe: observingWithin(task) });
    expect(await app.host.attach()).toBe('running');
    for (let started = 2; started <= BACKGROUND_START_TRIES; started++) {
      await app.end();
      await app.restored(started);
    }
    await app.end();
    await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
    expect(app.launched).toEqual(['app', 'app', 'app']);

    expect(await app.host.start()).toBe('running');
    expect(app.launched.at(-1)).toBe('user');
    await app.end();
    await app.restored(5);
    expect(app.launched.at(-1)).toBe('app');
  });

  test('a start made five minutes earlier no longer counts toward the three', async ({ task }) => {
    let now = START;
    const app = startingApp({ now: () => now, observe: observingWithin(task) });
    expect(await app.host.attach()).toBe('running');
    for (let started = 2; started <= BACKGROUND_START_TRIES; started++) {
      await app.end();
      await app.restored(started);
    }
    now += BACKGROUND_START_TRY_WINDOW_MS;
    await app.end();
    await app.restored(BACKGROUND_START_TRIES + 1);
  });

  test('a start at app open that never comes up is followed by two more, then the app reports it could not start and starts nothing more', async ({
    task,
  }) => {
    const app = startingApp({ ...neverUp, observe: observingWithin(task) });
    expect(await app.host.attach()).toBe('connecting');
    await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
    expect(app.launched).toEqual(['app', 'app', 'app']);
  });

  test('Try again begins the three again: its own start is the first, it answers connecting when that start does not come up, and the app makes the two more', async ({
    task,
  }) => {
    const app = startingApp({ ...neverUp, observe: observingWithin(task) });
    await app.host.attach();
    await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
    expect(await app.host.start()).toBe('connecting');
    await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
    expect(app.launched).toEqual(['app', 'app', 'app', 'user', 'app', 'app']);
  });

  test('an open of a local brain after the three are used makes one start and no further ones', async ({
    task,
  }) => {
    const app = startingApp({ ...neverUp, observe: observingWithin(task) });
    await app.host.attach();
    await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
    expect(await app.brainServers.start(request)).toMatchObject({
      kind: 'failed',
      failure: { kind: 'background-unavailable', status: 'could-not-start' },
    });
    expect(app.launched).toEqual(['app', 'app', 'app', 'app']);
    expect(app.host.status()).toBe('could-not-start');
  });

  test('an open of a local brain made while the background process is gone completes once the app has started it again', async ({
    task,
  }) => {
    const app = startingApp({
      observe: observingWithin(task),
      holdStarts: true,
      handlers: { [START_BRAIN_SERVER_REQUEST]: () => ready },
    });
    const attached = app.host.attach();
    await app.releaseStart();
    expect(await attached).toBe('running');
    await app.end();
    await vi.waitFor(() => expect(app.launched).toHaveLength(2), app.observe());
    const opened = app.brainServers.start(request);
    await app.releaseStart();
    await expect(opened).resolves.toEqual(ready);
    expect(app.launched).toEqual(['app', 'app']);
  });

  test.for(['stop', 'quit', 'update'])(
    'an end the background process announced as %s is not undone',
    async (reason, { task }) => {
      const app = startingApp({ observe: observingWithin(task) });
      expect(await app.host.attach()).toBe('running');
      await app.end(reason);
      await vi.waitFor(() => expect(app.host.status()).toBe('could-not-start'), app.observe());
      expect(app.launched).toEqual(['app']);
    },
  );

  test.for(['bundle-replaced', 'replaced'])(
    'after an end the background process announced as %s, the app starts it again from its own install',
    async (reason, { task }) => {
      const app = startingApp({ observe: observingWithin(task) });
      expect(await app.host.attach()).toBe('running');
      await app.end(reason);
      await app.restored(2);
      expect(app.launched).toEqual(['app', 'app']);
    },
  );

  test('an end the background process announced as a signal is undone like any other unexpected end', async ({
    task,
  }) => {
    const app = startingApp({ observe: observingWithin(task) });
    expect(await app.host.attach()).toBe('running');
    await app.end('signal');
    await app.restored(2);
  });

  test('while the app is quitting or its session is ending it does not bring the background process back, and does once that is over', async ({
    task,
  }) => {
    let ending = true;
    let asked = 0;
    const app = startingApp({
      observe: observingWithin(task),
      reconnectMs: 50,
      appEnding: () => {
        asked++;
        return ending;
      },
    });
    expect(await app.host.attach()).toBe('running');
    await app.end();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(1), app.observe());
    expect(app.launched).toEqual(['app']);
    ending = false;
    await app.restored(2);
  });

  test('while a restore is held because the app is ending, the app reports it could not start, and Try again still starts it', async ({
    task,
  }) => {
    let asked = 0;
    const app = startingApp({
      observe: observingWithin(task),
      reconnectMs: 50,
      appEnding: () => {
        asked++;
        return true;
      },
    });
    expect(await app.host.attach()).toBe('running');
    await app.end();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(1), app.observe());
    expect(app.host.status()).toBe('could-not-start');
    expect(app.launched).toEqual(['app']);

    expect(await app.host.start()).toBe('running');
    expect(app.launched).toEqual(['app', 'user']);
  });
});

function waitingOpen(app: ReturnType<typeof startingApp>) {
  const answered: string[] = [];
  const runs = watchBackgroundRuns(app.host);
  const waits = createStartWaits({
    brainServers: {
      start: async (...args) => {
        const result = await app.brainServers.start(...args);
        answered.push(result.kind);
        return result;
      },
      leave: (waiterId) => app.brainServers.leave(waiterId),
      cancel: (waiterId) => app.brainServers.cancel(waiterId),
    },
    runs,
    serverOptions: () => request.serverOptions,
    afterOlderServer: async () => undefined,
  });
  teardown.push(async () => {
    waits.dispose();
    runs.dispose();
  });
  const outcome = waits.run(
    waits.begin(null, 'window-open'),
    { mode: 'start-or-reuse', target: request.target },
    'folder',
  );
  return { outcome, answered };
}

function drainingApp(task: { readonly timeout: number }) {
  const drainAsked = Promise.withResolvers<void>();
  const app = startingApp({
    reconnectMs: 50,
    handlers: {
      drain: () => {
        drainAsked.resolve();
        return new Promise<never>(() => undefined);
      },
      [START_BRAIN_SERVER_REQUEST]: () => ready,
    },
    observe: observingWithin(task),
  });
  return { ...app, drainAsked: drainAsked.promise };
}

describe('a start asked for while the background process drains', () => {
  test('update preparation leaves a newer process alone even before the app attaches', async () => {
    const actions: string[] = [];
    await serveBackgroundProcess(
      {
        [HOLD_REQUEST]: () => actions.push('hold'),
        drain: () => {
          actions.push('drain');
          throw new ControlError('busy', 'Unsaved edit');
        },
      },
      '1.1.0',
    );
    const { host } = openingClient(
      (trigger) => {
        actions.push(trigger);
        writeProcessRecord();
      },
      {},
      { version: '1.0.0', replaceOtherVersion: true },
    );

    await expect(host.drainForUpdate()).resolves.toBeUndefined();
    expect(host.status()).toBe('newer-host');

    rmSync(paths.discoveryPath);
    host.resumeAfterUpdate();
    expect(await host.attach()).toBe('newer-host');
    expect(actions).toEqual([]);
  });

  test('once an older app has stepped back for a newer process, resuming after update preparation ended a command-line process starts nothing', async () => {
    const actions: string[] = [];
    const newer = await serveBackgroundProcess(
      { [HOLD_REQUEST]: () => actions.push('hold'), drain: () => actions.push('drain') },
      '1.1.0',
    );
    const { host } = openingClient(
      (trigger) => actions.push(trigger),
      {},
      { version: '1.0.0', replaceOtherVersion: true },
    );
    expect(await host.attach()).toBe('newer-host');
    await endBackgroundProcess(newer);
    const commandLine = await serveBackgroundProcess(
      {
        drain: () => {
          actions.push('command-line drain');
          setImmediate(() => void endBackgroundProcess(commandLine));
        },
      },
      '1.1.0',
      'cli',
    );

    await expect(host.drainForUpdate()).resolves.toBeUndefined();
    host.resumeAfterUpdate();
    expect(await host.attach()).toBe('newer-host');
    expect(actions).toEqual(['command-line drain']);
  });

  test('an open of a local brain that meets a background process another client is draining starts it once that process has gone, and opens', async ({
    task,
  }) => {
    const app = startingApp({
      reconnectMs: 50,
      handlers: { [START_BRAIN_SERVER_REQUEST]: () => ready },
      observe: observingWithin(task),
    });
    writeProcessRecord({ draining: true });
    const open = waitingOpen(app);
    await vi.waitFor(() => expect(open.answered).toEqual(['failed']), app.observe());
    expect(app.launched).toEqual([]);
    rmSync(paths.discoveryPath, { force: true });
    await vi.waitFor(() => expect(app.launched).toEqual(['app']), app.observe());
    expect(await open.outcome).toMatchObject({ kind: 'ready' });
  });

  test('a Start made while the app’s own update drain runs starts the background process as Start when that drain fails after the process has ended', async ({
    task,
  }) => {
    const app = drainingApp(task);
    expect(await app.host.attach()).toBe('running');
    const drained = app.host.drainForUpdate(60_000).catch((error: unknown) => error);
    await app.drainAsked;
    await app.host.start();
    await app.end();
    expect(await drained).toMatchObject({ name: 'BackgroundHostDrainError' });
    await app.restored(2);
    expect(app.launched).toEqual(['app', 'user']);
  });

  test('an open of a local brain waiting while the app’s own update drain runs opens when that drain fails after the process has ended', async ({
    task,
  }) => {
    const app = drainingApp(task);
    expect(await app.host.attach()).toBe('running');
    const drained = app.host.drainForUpdate(60_000).catch((error: unknown) => error);
    await app.drainAsked;
    const open = waitingOpen(app);
    await vi.waitFor(() => expect(open.answered).toEqual(['failed']), app.observe());
    await app.end();
    expect(await drained).toMatchObject({ name: 'BackgroundHostDrainError' });
    await vi.waitFor(() => expect(app.launched).toEqual(['app', 'app']), app.observe());
    expect(await open.outcome).toMatchObject({ kind: 'ready' });
  });
});

describe('the one start an open owes once the background process has gone', () => {
  const START = Date.UTC(2026, 10, 26, 12);
  const RECONNECT_MS = 50;

  function openOwedAfterDrain(
    options: Pick<Parameters<typeof startingApp>[0], 'handlers' | 'startsComeUp' | 'startWaitMs'>,
    task: { readonly timeout: number },
  ) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    teardown.push(async () => {
      vi.useRealTimers();
    });
    let replays = 0;
    const app = startingApp({
      ...options,
      now: () => START,
      reconnectMs: RECONNECT_MS,
      appEnding: () => {
        replays++;
        return false;
      },
      observe: observingWithin(task),
    });
    const poll = () => {
      vi.advanceTimersByTime(RECONNECT_MS);
      return app.host.attach();
    };
    const owe = async () => {
      writeProcessRecord({ draining: true });
      expect(await app.brainServers.start(request)).toMatchObject({ kind: 'failed' });
      expect(app.launched).toEqual([]);
      rmSync(paths.discoveryPath, { force: true });
      expect(await poll()).toBe('could-not-start');
      expect(replays, 'the reconnect poll replayed the owed open').toBe(1);
      expect(app.launched).toEqual(['app']);
    };
    return { ...app, poll, owe };
  }

  test('a replayed open whose start does not come up owes nothing more and uses none of the app’s three starts', async ({
    task,
  }) => {
    const app = openOwedAfterDrain({ startsComeUp: false, startWaitMs: 100 }, task);
    await app.owe();
    expect(await app.poll()).toBe('could-not-start');
    expect(app.launched).toEqual(['app']);

    expect(await app.host.attach()).toBe('connecting');
    for (let poll = 1; poll < BACKGROUND_START_TRIES; poll++)
      expect(await app.poll()).toBe('connecting');
    expect(await app.poll()).toBe('could-not-start');
    expect(app.launched).toEqual(['app', 'app', 'app', 'app']);
  });

  test('a replayed open whose start comes up but cannot be attached starts nothing more once that process has gone', async ({
    task,
  }) => {
    let importsAsked = 0;
    const app = openOwedAfterDrain(
      {
        handlers: {
          'import-bindings': () => {
            importsAsked++;
            throw new Error('the background process went away while the app attached');
          },
        },
      },
      task,
    );
    await app.owe();
    expect(importsAsked, 'the replayed open’s start came up and the app began attaching it').toBe(
      1,
    );
    await app.end();
    expect(await app.poll()).toBe('could-not-start');
    expect(app.launched).toEqual(['app']);
  });
});

describe('opening a brain through the background process', () => {
  test('only a pending removal admits one move for the same brain and request', async () => {
    const brain = 'https://cloud.example/brains/3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const earlier = brain.replace('/brains/', '/projects/');
    const question = { requestId: 'removal', folder: '/chosen', projectUrl: earlier };
    const moved: string[] = [];
    await serveBackgroundProcess({
      'ask-without-removal': (_params, connection) =>
        connection.ask('trash-bound-folder', question),
      folder: async (params, connection) => {
        expect(params.args).toEqual([brain, question.requestId, question.folder]);
        expect(
          await connection.ask('trash-bound-folder', {
            ...question,
            projectUrl: 'another-brain',
          }),
        ).toBeNull();
        expect(
          await connection.ask('trash-bound-folder', {
            ...question,
            requestId: 'another-request',
          }),
        ).toBeNull();
        const value = await connection.ask('trash-bound-folder', question);
        expect(await connection.ask('trash-bound-folder', question)).toBeNull();
        return { value };
      },
    });
    const { host } = openingClient(() => undefined, {
      trashBoundFolder: (folder, admit) =>
        moveItemToTrash(
          {
            platform: 'darwin',
            realpath: (path) => `${path}/resolved`,
            trashItem: async (path) => {
              moved.push(path);
            },
          },
          folder,
          admit,
        ),
    });
    expect(await host.ask('ask-without-removal', {})).toEqual({ answered: true, reply: null });
    expect(await host.folderBindings.remove(brain, question.requestId, question.folder)).toEqual({
      ok: true,
    });
    expect(await host.ask('ask-without-removal', {})).toEqual({ answered: true, reply: null });
    expect(moved).toEqual(['/chosen/resolved']);
  });

  test('only a pending delete that asked for the Trash admits one move of the folder its background process names', async () => {
    const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const moved: string[] = [];
    const requests: Record<string, unknown>[] = [];
    await serveBackgroundProcess({
      'ask-without-delete': (_params, connection) =>
        connection.ask(TRASH_BRAIN_FOLDER_ASK, { requestId: 'none', folder: '/notes' }),
      [DELETE_LOCAL_BRAIN_REQUEST]: async (params, connection) => {
        requests.push(params);
        const requestId = String(params.requestId);
        const asked = (overrides: Record<string, unknown> = {}) =>
          connection.ask(TRASH_BRAIN_FOLDER_ASK, { requestId, folder: '/notes', ...overrides });
        if (params.moveFolderToTrash === false) return { leaveAsked: await asked() };
        return {
          otherRequest: await asked({ requestId: 'another-request' }),
          relative: await asked({ folder: 'notes' }),
          admitted: await asked(),
          again: await asked(),
        };
      },
    });
    const { host } = openingClient(() => undefined, {
      trashBrainFolder: (folder, admit) =>
        moveItemToTrash(
          {
            platform: 'darwin',
            realpath: (path) => `${path}/resolved`,
            trashItem: async (path) => {
              moved.push(path);
            },
          },
          folder,
          admit,
        ),
    });

    expect(await host.ask('ask-without-delete', {})).toEqual({ answered: true, reply: null });
    expect(
      await host.deleteLocalBrain({ brainId: brain(brainId), moveFolderToTrash: false }),
    ).toEqual({
      leaveAsked: null,
    });
    expect(
      await host.deleteLocalBrain({ brainId: brain(brainId), moveFolderToTrash: true }),
    ).toEqual({
      otherRequest: null,
      relative: null,
      admitted: { ok: true },
      again: null,
    });
    expect(moved).toEqual(['/notes/resolved']);
    expect(requests).toEqual([
      { brainId, moveFolderToTrash: false, requestId: expect.any(String) },
      { brainId, moveFolderToTrash: true, requestId: expect.any(String) },
    ]);
    expect(requests[0]?.requestId).not.toBe(requests[1]?.requestId);
  });

  test('the host questions preserve brain identity for the picker and upload confirmation', async () => {
    const brainUrl = 'https://cloud.example/brains/invoking';
    const seen: unknown[] = [];
    await serveBackgroundProcess({
      'test-folder-dialogs': async (_params, connection) => ({
        folder: await connection.ask('prompt-folder', {
          projectUrl: brainUrl,
          defaultPath: '/start',
        }),
        confirmed: await connection.ask('confirm-seed', {
          projectUrl: brainUrl,
          folder: '/picked',
          projectName: 'Invoking',
        }),
      }),
    });
    const { host } = openingClient(() => undefined, {
      promptFolder: async (input) => {
        seen.push(input);
        return '/picked';
      },
      confirmSeedFolder: async (input) => {
        seen.push(input);
        return true;
      },
    });
    expect(await host.ask('test-folder-dialogs', {})).toEqual({
      answered: true,
      reply: { folder: '/picked', confirmed: true },
    });
    expect(seen).toEqual([
      { projectUrl: brainUrl, defaultPath: '/start' },
      { projectUrl: brainUrl, folder: '/picked', projectName: 'Invoking' },
    ]);
  });

  test('a background process from another build is asked about a Cloud brain at the /projects/ address it keys by, and its questions reach the app under /brains/', async () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const earlier = `https://cloud.example/projects/${id}`;
    const brain = `https://cloud.example/brains/${id}`;
    const relayed: unknown[] = [];
    const seen: unknown[] = [];
    await serveBackgroundProcess(
      {
        folder: (params) => {
          relayed.push(params.args);
          return { value: null };
        },
        'test-folder-dialogs': async (_params, connection) => ({
          folder: await connection.ask('prompt-folder', { projectUrl: earlier }),
          confirmed: await connection.ask('confirm-seed', {
            projectUrl: earlier,
            folder: '/picked',
            projectName: 'Notes',
          }),
        }),
      },
      'an-earlier-build',
    );
    const { host } = openingClient(() => undefined, {
      promptFolder: async (input) => {
        seen.push(input);
        return '/picked';
      },
      confirmSeedFolder: async (input) => {
        seen.push(input);
        return true;
      },
    });

    await host.folderBindings.unbind(brain, '/work/notes');
    expect(relayed).toEqual([[earlier, '/work/notes']]);
    await host.ask('test-folder-dialogs', {});
    expect(seen).toEqual([
      { projectUrl: brain },
      { projectUrl: brain, folder: '/picked', projectName: 'Notes' },
    ]);
  });

  test('an open starts the background process when it is not running, even while a reconnect attempt is in flight', async () => {
    const launches: AppLaunchTrigger[] = [];
    const starts: unknown[] = [];
    const { host, brainServers } = openingClient((trigger) => {
      launches.push(trigger);
      void serveBackgroundProcess({
        [START_BRAIN_SERVER_REQUEST]: (params) => {
          starts.push(params);
          return ready;
        },
      });
    });
    const reconnecting = host.ask('folder-states', {});
    expect(await brainServers.start(request)).toEqual(ready);
    expect(await reconnecting).toEqual({ answered: false });
    expect(launches).toEqual(['app']);
    expect(starts).toEqual([request]);
  });

  test('an open during an update drain says the background process is restarting for an update', async () => {
    const drainReached = Promise.withResolvers<void>();
    const drainAnswer = Promise.withResolvers<null>();
    const { host, brainServers } = openingClient(() => undefined);
    await serveBackgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: () => ready,
      drain: () => {
        drainReached.resolve();
        return drainAnswer.promise;
      },
    });
    expect(await host.attach()).toBe('running');
    const drained = host.drainForUpdate().catch((error: unknown) => error);
    await drainReached.promise;
    expect(await brainServers.start(request)).toEqual({
      kind: 'failed',
      failure: {
        kind: 'background-unavailable',
        status: 'running',
        message: 'The background process is restarting for an app update. Try again in a moment.',
      },
    });
    drainAnswer.reject(new Error('drain refused by the test'));
    expect(await drained).toBeInstanceOf(Error);
  });
});

const ENDPOINT: LocalEndpointValue = {
  origin: 'https://127.0.0.1:43123',
  capability: 'A'.repeat(43),
  fingerprint256: Array.from({ length: 32 }, () => 'AB').join(':'),
  offersStartAtLogin: true,
};

const RESTARTED_ENDPOINT: LocalEndpointValue = {
  origin: 'https://127.0.0.1:43124',
  capability: 'B'.repeat(43),
  fingerprint256: Array.from({ length: 32 }, () => 'CD').join(':'),
  offersStartAtLogin: true,
};

describe('main’s read of the background process’s endpoint', () => {
  test('an older app leaves the newer process alone on attach and Try again, even when it could refuse a drain, and Try again starts nothing once it has gone', async () => {
    const actions: string[] = [];
    const newer = await serveBackgroundProcess(
      {
        drain: () => {
          actions.push('drain');
          throw new ControlError('busy', 'Unsaved edit');
        },
        [HOLD_REQUEST]: () => actions.push('hold'),
      },
      '0.90.0-cloud.10',
    );
    const { host } = openingClient(
      (trigger) => actions.push(trigger),
      {},
      {
        version: '0.90.0-cloud.9',
        replaceOtherVersion: true,
      },
    );
    const windows = createLocalEndpointValue({ host, push: () => {} });
    teardown.push(async () => windows.dispose());

    const attached = await host.attach();
    const retried = await host.start();
    await endBackgroundProcess(newer);
    const retriedAfterItEnded = await host.start();
    expect({
      attached,
      retried,
      retriedAfterItEnded,
      window: windows.statusForWindows(),
      actions,
    }).toEqual({
      attached: 'newer-host',
      retried: 'newer-host',
      retriedAfterItEnded: 'newer-host',
      window: 'newer-host',
      actions: [],
    });
  });

  test('Try again asks the held build once per start until it can hand over, then keeps the matching build', async ({
    task,
  }) => {
    const observe = observingWithin(task);
    const drains: number[] = [];
    const launches: AppLaunchTrigger[] = [];
    let saved = false;
    const old = await serveBackgroundProcess(
      {
        drain(params, connection) {
          if (params.replacing !== true)
            throw new ControlError('bad-request', 'Expected replacement');
          drains.push(connection.id);
          if (!saved) throw new ControlError('busy', 'Unsaved edit');
          setImmediate(() => {
            old.publish('menu', { kind: 'stopping', reason: 'replaced' });
            void endBackgroundProcess(old);
          });
          return null;
        },
      },
      'old',
    );
    const { host } = openingClient(
      (trigger) => {
        launches.push(trigger);
        void serveBackgroundProcess({
          [LOCAL_ENDPOINT_REQUEST]: () => ENDPOINT,
          drain: (_params, connection) => {
            drains.push(connection.id);
            throw new ControlError('busy', 'Unexpected replacement');
          },
        });
      },
      { quitWindows: async () => 'stayed' },
      { replaceOtherVersion: true },
    );
    const windows = createLocalEndpointValue({ host, push: () => {} });
    teardown.push(async () => windows.dispose());
    await host.attach();
    const [held] = old.connections();
    assert.isDefined(held);
    await host.attach();
    expect(drains).toEqual([held.id]);
    expect(windows.statusForWindows()).toBe('shutdown-unconfirmed');

    await host.start();
    expect(drains).toEqual([held.id, held.id]);
    expect(launches).toEqual([]);
    expect(host.status()).toBe('running');
    expect(windows.statusForWindows()).toBe('shutdown-unconfirmed');
    expect(await held.ask(QUIT_WINDOWS_ASK, {})).toEqual({ answer: 'stayed' });

    saved = true;
    await host.start();
    expect(drains).toEqual([held.id, held.id, held.id]);
    expect(launches).toEqual(['user']);
    await expect
      .poll(() => windows.current(), observe())
      .toEqual({
        state: 'available',
        endpoint: {
          origin: ENDPOINT.origin,
          capability: ENDPOINT.capability,
          offersStartAtLogin: true,
        },
      });
    expect(windows.statusForWindows()).toBe('running');
    expect(await host.start()).toBe('running');
    expect(drains).toHaveLength(3);
    expect(launches).toEqual(['user']);
  });

  test('personal settings follow readiness, settings signals and a reconnected control socket', async () => {
    let theme: 'light' | 'dark' = 'dark';
    let language: LanguagePreference = 'fr';
    let reads = 0;
    let activeReads = 0;
    let maximumActiveReads = 0;
    let gate: Promise<void> | null = null;
    let started = () => {};
    let available = true;
    let notify = () => {};
    let undecodable = false;
    let incompleteWriteReply = false;
    const file = thisComputersSettingsFile(paths);
    const service = createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store: settingsFileStore(file),
      changed: () => notify(),
    });
    const answering = await startAnsweringEndpoint(
      async () => SIGNED_OUT,
      {
        read: async () => {
          reads += 1;
          activeReads += 1;
          maximumActiveReads = Math.max(maximumActiveReads, activeReads);
          const captured = {
            kind: 'settings',
            settings: {
              settings: {
                'appearance.theme': {
                  value: theme,
                  source: 'chosen',
                  capabilities: { change: { allowed: true, reasons: [] } },
                },
                'appearance.language': {
                  value: language,
                  source: 'chosen',
                  capabilities: { change: { allowed: true, reasons: [] } },
                },
              },
            },
          } as const;
          const wait = gate;
          started();
          await wait;
          activeReads -= 1;
          return available ? captured : { kind: 'state', state: 'cloud_unreachable' };
        },
        change: async () => {
          throw new Error('main never changes personal settings');
        },
      },
      {
        ...service,
        change: async (input) => {
          const outcome = await service.change(input);
          if (incompleteWriteReply && (outcome.kind === 'stored' || outcome.kind === 'unchanged')) {
            return { ...outcome, answer: { settings: {} } };
          }
          return outcome;
        },
        read: async () => {
          const result = await service.read();
          if (!undecodable) return result;
          return {
            ...result,
            settings: {
              ...result.settings,
              'spelling.checkWhileTyping': {
                value: 'future',
                source: 'chosen',
                capabilities: { change: { allowed: true, reasons: [] } },
              },
            },
          };
        },
      },
    );
    const first = await serveBackgroundProcess({
      [LOCAL_ENDPOINT_REQUEST]: () => answering.endpoint.value,
    });
    notify = () => first.publish('settings', { kind: 'changed' });
    const { host } = openingClient(() => undefined);
    let settingsSignals = 0;
    host.onPersonalSettingsChanged(() => {
      settingsSignals += 1;
    });
    const listeners = new Set<() => void>();
    const endpoint = createLocalEndpointValue({
      host,
      push: () => {
        for (const listener of listeners) listener();
      },
    });
    const source = {
      current: () => {
        const read = endpoint.current();
        const delivered = endpoint.deliveredCertificate();
        return read.state === 'available' && delivered !== null
          ? { ...read.endpoint, fingerprint256: delivered.fingerprint256 }
          : null;
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const spelling: unknown[] = [];
    const engine = {
      availableSpellCheckerLanguages: ['vi', 'de', 'en-US'],
      setSpellCheckerEnabled: vi.fn(),
      setSpellCheckerLanguages: vi.fn(),
    };
    const applied: unknown[] = [];
    const settings = createDesktopPersonalSettings({
      paths,
      translate: (text) => text,
      hasDeviceAuthority: true,
      refreshMenu() {},
      applySpelling: (enabled, change) => {
        spelling.push({ enabled, change });
        applySpelling(engine, 'linux', 'en-US', enabled, change);
      },
      applyTheme: (value) => applied.push({ theme: value }),
      applyLanguage: (value) => applied.push({ language: value }),
    });
    settings.start();
    applied.length = 0;
    const stop = settings.follow({
      endpoint: source,
      client: createMainSettingsClient(source.current),
      changes: host,
    });
    teardown.push(async () => {
      await stop();
      endpoint.dispose();
    });
    expect(reads).toBe(0);
    await host.attach();
    await expect.poll(() => settings.current()).toEqual({ theme: 'dark', language: 'fr' });
    expect(applied).toEqual([{ theme: 'dark' }, { language: 'fr' }]);

    theme = 'light';
    language = 'es';
    first.publish('settings', { kind: 'changed' });
    await expect.poll(() => settings.current()).toEqual({ theme: 'light', language: 'es' });
    expect(applied).toEqual([
      { theme: 'dark' },
      { language: 'fr' },
      { theme: 'light' },
      { language: 'es' },
    ]);

    const heldRead = Promise.withResolvers<void>();
    const readReached = Promise.withResolvers<void>();
    teardown.push(async () => heldRead.resolve());
    gate = heldRead.promise;
    started = readReached.resolve;
    first.publish('settings', { kind: 'changed' });
    await readReached.promise;
    const client = createMainSettingsClient(source.current);
    const appliedBeforeChange = spelling.length;
    await client.device.settings.update({
      set: { 'spelling.languages': ['vi'], 'spelling.checkWhileTyping': false },
    });
    await expect
      .poll(() => spelling.at(-1))
      .toEqual({ enabled: false, change: { kind: 'set', languages: ['vi'] } });
    expect(spelling.slice(appliedBeforeChange)).toEqual([
      { enabled: false, change: { kind: 'set', languages: ['vi'] } },
    ]);
    expect(activeReads).toBe(1);
    theme = 'dark';
    language = 'ko';
    first.publish('settings', { kind: 'changed' });
    first.publish('settings', { kind: 'changed' });
    await expect.poll(() => settingsSignals).toBe(5);
    expect(reads).toBe(3);
    gate = null;
    heldRead.resolve();
    await expect.poll(() => settings.current()).toEqual({ theme: 'dark', language: 'ko' });
    expect(reads).toBe(4);
    expect(maximumActiveReads).toBe(1);
    expect(applied).toEqual([
      { theme: 'dark' },
      { language: 'fr' },
      { theme: 'light' },
      { language: 'es' },
      { theme: 'dark' },
      { language: 'ko' },
    ]);
    expect(settingsSignals).toBe(5);

    expect(await settings.setSpelling()).toEqual({ status: 'applied', enabled: true });
    expect((await client.device.settings.get()).settings['spelling.checkWhileTyping']?.value).toBe(
      true,
    );
    expect(settings.read('spelling.checkWhileTyping').value).toBe(true);
    const clicked = Promise.withResolvers<Awaited<ReturnType<typeof settings.setSpelling>>>();
    const menu = buildSpellcheckMenuTemplate({
      params: {
        misspelledWord: 'teh',
        selectionText: '',
        dictionarySuggestions: [],
        editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
      },
      spellCheckEnabled: settings.read('spelling.checkWhileTyping').value,
      canChangeSpellCheck: settings.canChangeSpelling(),
      canViewInSource: false,
      actions: {
        setSpellCheckEnabled: (target) => clicked.resolve(settings.setSpelling(target)),
        replaceMisspelling: vi.fn(),
        addToDictionary: vi.fn(),
        lookUp: vi.fn(),
        search: vi.fn(),
        viewInSource: vi.fn(),
      },
    });
    const disable = menu.find((item) => item.label === 'Disable Spell Check');
    assert(disable?.click);
    (disable.click as () => void)();
    expect(await clicked.promise).toEqual({ status: 'applied', enabled: false });
    expect((await client.device.settings.get()).settings['spelling.checkWhileTyping']?.value).toBe(
      false,
    );
    expect(engine.setSpellCheckerEnabled).toHaveBeenLastCalledWith(false);
    writeFileSync(file.path, 'spelling: broken');
    expect(await settings.setSpelling(true)).toMatchObject({ status: 'refused' });
    expect(settings.read('spelling.checkWhileTyping').value).toBe(false);
    notify();
    await expect
      .poll(() => settings.read('spelling.checkWhileTyping').answeredEntry?.source)
      .toBe('unusable');
    expect(settings.canChangeSpelling()).toBe(false);
    writeFileSync(file.path, 'spelling:\n  checkWhileTyping: false\n  languages: [vi]\n');
    notify();
    await expect.poll(() => settings.canChangeSpelling()).toBe(true);
    undecodable = true;
    await client.device.settings.update({ set: { 'spelling.languages': ['de'] } });
    await expect
      .poll(() => spelling.at(-1))
      .toEqual({ enabled: true, change: { kind: 'set', languages: ['de'] } });
    expect(settings.read('spelling.checkWhileTyping').answeredEntry).toBeUndefined();
    undecodable = false;
    const statuses: string[] = [];
    const stopStatus = settings.subscribe('spelling.checkWhileTyping', (reading) =>
      statuses.push(reading.state),
    );
    writeFileSync(file.path, 'spelling: [');
    notify();
    await expect.poll(() => settings.read('spelling.checkWhileTyping').state).toBe('unreadable');
    expect(settings.canChangeSpelling()).toBe(false);
    writeFileSync(file.path, '');
    notify();
    await expect.poll(() => settings.read('spelling.checkWhileTyping').state).toBe('answered');
    expect(settings.read('spelling.checkWhileTyping').answeredEntry?.source).toBe('default');
    expect(statuses).toEqual(['unreadable', 'answered']);
    stopStatus();
    expect(settings.canChangeSpelling()).toBe(true);
    incompleteWriteReply = true;
    expect(await settings.setSpelling(false)).toMatchObject({ status: 'unconfirmed' });
    await expect.poll(() => settings.canChangeSpelling()).toBe(true);
    expect(settings.read('spelling.checkWhileTyping').value).toBe(false);

    available = false;
    const failedReadReached = Promise.withResolvers<void>();
    started = failedReadReached.resolve;
    first.publish('settings', { kind: 'changed' });
    await failedReadReached.promise;
    const recoveryReadReached = Promise.withResolvers<void>();
    const recoveryRead = Promise.withResolvers<void>();
    teardown.push(async () => recoveryRead.resolve());
    gate = recoveryRead.promise;
    started = recoveryReadReached.resolve;
    first.publish('settings', { kind: 'changed' });
    await recoveryReadReached.promise;
    expect(settings.current()).toEqual({ theme: 'dark', language: 'ko' });
    available = true;
    recoveryRead.resolve();
    gate = null;

    await endBackgroundProcess(first);
    await expect.poll(() => host.status()).toBe('connecting');
    await expect.poll(() => settings.canChangeSpelling()).toBe(false);
    expect(settings.read('spelling.checkWhileTyping')).toMatchObject({
      state: 'last-known',
      value: false,
    });
    theme = 'dark';
    language = 'pt-BR';
    await serveBackgroundProcess({ [LOCAL_ENDPOINT_REQUEST]: () => answering.endpoint.value });
    expect(await host.attach()).toBe('running');
    await expect.poll(() => settings.current()).toEqual({ theme: 'dark', language: 'pt-BR' });
    await expect.poll(() => settings.canChangeSpelling()).toBe(true);
  });
  test('main reads the endpoint of the background process it holds, and a new connection’s after a restart', async () => {
    const { host } = openingClient(() => undefined);
    const statuses: string[] = [];
    host.onStatus((status) => statuses.push(status));
    expect(await host.localEndpoint()).toEqual({ state: 'none-yet' });

    const first = await serveBackgroundProcess({ [LOCAL_ENDPOINT_REQUEST]: () => ENDPOINT });
    expect(await host.attach()).toBe('running');
    expect(await host.localEndpoint()).toEqual({ state: 'available', endpoint: ENDPOINT });

    await endBackgroundProcess(first);
    await vi.waitFor(() => expect(host.status()).toBe('connecting'));
    expect(await host.localEndpoint()).toEqual({ state: 'none-yet' });

    await serveBackgroundProcess({ [LOCAL_ENDPOINT_REQUEST]: () => RESTARTED_ENDPOINT });
    expect(await host.attach()).toBe('running');
    expect(statuses.filter((status) => status === 'running')).toHaveLength(2);
    expect(await host.localEndpoint()).toEqual({
      state: 'available',
      endpoint: RESTARTED_ENDPOINT,
    });
  });

  test('main reads nothing from a connection until its adoption has finished', async () => {
    const importing = Promise.withResolvers<void>();
    const imported = Promise.withResolvers<{ imported: number; carried: boolean }>();
    await serveBackgroundProcess({
      'import-bindings': () => {
        importing.resolve();
        return imported.promise;
      },
      [LOCAL_ENDPOINT_REQUEST]: () => ENDPOINT,
    });
    const { host } = openingClient(() => undefined);

    const attached = host.attach();
    await importing.promise;
    expect(await host.localEndpoint()).toEqual({ state: 'none-yet' });

    imported.resolve({ imported: 0, carried: true });
    expect(await attached).toBe('running');
    expect(await host.localEndpoint()).toEqual({ state: 'available', endpoint: ENDPOINT });
  });

  test.each([
    ['does not know the request', {}, 'test'],
    [
      'answers a value main cannot read',
      { [LOCAL_ENDPOINT_REQUEST]: () => ({ ...ENDPOINT, origin: 'http://127.0.0.1:43123' }) },
      'test',
    ],
    ['runs another version', { [LOCAL_ENDPOINT_REQUEST]: () => ENDPOINT }, 'other'],
  ] as const)(
    'main gives windows unavailable from a background process that %s, and stays attached to it',
    async (_name, handlers, version) => {
      const { host } = openingClient(() => undefined);
      await serveBackgroundProcess(handlers, version);
      expect(await host.attach()).toBe('running');

      expect(await host.localEndpoint()).toEqual({ state: 'unavailable' });
      expect(host.status()).toBe('running');
    },
  );
});

test('main exchanges requests, events, and open windows with a replacement background host', async ({
  task,
}) => {
  const deadline = performance.now() + task.timeout;
  const observationTimeout = () => {
    const timeout = Math.floor((deadline - performance.now()) / 2);
    expect(timeout, 'time left to observe the control connection').toBeGreaterThan(0);
    return { timeout };
  };
  const origin = 'https://reconnect.example';
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const brainUrl = `${origin}/brains/${brainId}`;
  const openBrains: AppWindowEntry[] = [
    { kind: 'cloud', origin, brainId },
    { kind: 'local', path: join(home, 'local-notes') },
  ];
  const accountChanges: [string, boolean][] = [];
  const folderChanges: CloudFolderStateEvent[] = [];
  let settingsChanged = false;
  const { host } = openingClient(
    () => undefined,
    { promptFolder: async ({ defaultPath }) => join(String(defaultPath), 'picked') },
    { onAccountChange: (origin, signedIn) => accountChanges.push([origin, signedIn]) },
  );
  host.folderBindings.onState((event) => folderChanges.push(event));
  host.onPersonalSettingsChanged(() => {
    settingsChanged = true;
  });
  host.reportOpenBrains(openBrains);
  const chats: AppChat[] = [
    {
      threadId: 'thread-1',
      title: 'Plan the launch',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      brain: { kind: 'cloud', brainId: 'brain-1' },
      state: 'working',
    },
  ];
  host.reportChats(chats);

  for (const { phase, signedIn, folder } of [
    { phase: 'first', signedIn: true, folder: '/work/first' },
    { phase: 'replacement', signedIn: false, folder: '/work/replacement' },
  ]) {
    const accountStatus = signedIn ? 'signed-in' : 'signed-out';
    const state: CloudFolderState = {
      projectUrl: brainUrl,
      folder,
      phase: 'up-to-date',
      pauseReason: null,
      progress: null,
      pending: 0,
      stuck: [],
      reachable: true,
      unseen: 0,
      activity: [],
      lastError: null,
      lastSyncedAt: null,
      updatedAt: 1,
    };
    const binding = { projectUrl: brainUrl, folder, principalId: null, state };
    const folderStates: (typeof binding)[] = [];
    let reportedBrains: unknown;
    let reportedChats: unknown;
    const server = await serveBackgroundProcess({
      'front-door': serveMethodRelay(
        {
          accountStatus: (requestedOrigin: string) =>
            requestedOrigin === origin ? accountStatus : 'unknown',
        },
        ['accountStatus'],
      ),
      'folder-states': () => folderStates,
      [APP_WINDOWS_REQUEST]: ({ projects: brains }) => {
        reportedBrains = brains;
        return null;
      },
      [APP_CHATS_REQUEST]: ({ chats: received }) => {
        reportedChats = received;
        return null;
      },
    });
    expect(await host.attach(), `${phase} host attaches`).toBe('running');
    expect(
      await host.frontDoor.accountStatus(origin),
      `${phase} host answers for the account`,
    ).toBe(accountStatus);

    settingsChanged = false;
    folderStates.push(binding);
    server.publish('gateway', { kind: 'account', origin, signedIn });
    server.publish('folders', { kind: 'state', projectUrl: brainUrl, state });
    server.publish('settings', { kind: 'changed' });
    await vi.waitFor(() => {
      expect(accountChanges, `${phase} host delivers the account event`).toContainEqual([
        origin,
        signedIn,
      ]);
      expect(folderChanges, `${phase} host delivers the folder state`).toContainEqual({
        projectUrl: brainUrl,
        state,
      });
      expect(settingsChanged, `${phase} host delivers the settings event`).toBe(true);
      expect(reportedBrains, `${phase} host receives the open windows`).toEqual(openBrains);
      expect(reportedChats, `${phase} host receives the app's chats`).toEqual(chats);
    }, observationTimeout());

    const app = server.connections().find((connection) => connection.client === 'app');
    assert.isDefined(app, `${phase} host has an app connection`);
    expect(
      await app.ask('prompt-folder', { projectUrl: brainUrl, defaultPath: folder }),
      `${phase} host receives the folder picker answer`,
    ).toBe(join(folder, 'picked'));

    if (phase === 'first') {
      await endBackgroundProcess(server);
      await vi.waitFor(() => expect(host.status()).toBe('connecting'), observationTimeout());
    }
  }
});

test('a Quit the background process asks in the same read as its reply to the app’s hello is answered from the app’s windows, and the app hears the process stop for it', async ({
  task,
}) => {
  const observe = observingWithin(task);
  let quits = 0;
  let asked: Promise<{ readonly reply: unknown; readonly heard: number }> | undefined;
  const server = await serveControlSocket(paths, {
    hello: () => {
      queueMicrotask(() => {
        const app = server.connections().find((connection) => connection.client === 'app');
        asked ??= app?.ask(QUIT_WINDOWS_ASK, {}).then((reply) => ({
          reply,
          heard: server.publish('menu', { kind: 'stopping', reason: 'quit' }),
        }));
      });
      return { pid: process.pid, port: GATEWAY_PORT, version: 'test', host: 'app' };
    },
    handlers: {
      'import-bindings': () => ({ imported: 0, carried: true }),
      'folder-states': () => [],
    },
  });
  teardown.push(() => server.close());
  writeProcessRecord();
  const { host } = openingClient(
    () => undefined,
    { quitWindows: async () => 'agreed' },
    {
      onQuit: () => {
        quits += 1;
      },
    },
  );
  expect(await host.attach()).toBe('running');
  expect(await asked).toEqual({ reply: { answer: 'agreed' }, heard: 1 });
  await vi.waitFor(() => expect(quits).toBe(1), observe());
});

test.each(['idle', 'busy', 'newer', 'same', 'conflict', 'wrong-successor', 'missing'])(
  'OSS replacement checks the %s owner before taking a hold',
  async (scenario) => {
    const actions: string[] = [];
    const version = '0.0.0-unknown';
    const buildId = 'a'.repeat(64);
    const proof = {
      slot: 'oss',
      service: { kind: 'device' },
      instance: 'first',
      buildId: scenario === 'same' ? buildId : 'b'.repeat(64),
    };
    const first = await serveBackgroundProcess(
      {
        [HOLD_REQUEST]: () => actions.push('hold'),
        drain: () => {
          actions.push('drain');
          if (scenario === 'busy') throw new ControlError('busy', 'work in progress');
          setImmediate(() => void endBackgroundProcess(first));
        },
      },
      scenario === 'newer' ? '1.2.3' : version,
      'app',
      scenario === 'missing' ? {} : proof,
    );
    const { host } = openingClient(
      () => {
        actions.push('launch');
        void serveBackgroundProcess(
          { [HOLD_REQUEST]: () => actions.push('hold') },
          version,
          'app',
          {
            ...proof,
            instance: 'second',
            buildId: scenario === 'wrong-successor' ? 'c'.repeat(64) : buildId,
          },
        );
      },
      {},
      {
        version,
        replaceOtherVersion: true,
        expectation: {
          slot: 'oss',
          buildId,
          ...(scenario === 'conflict' ? { explicitOrigin: 'https://other.example' } : {}),
        },
      },
    );
    const status = await host.attach();
    if (scenario === 'idle' || scenario === 'same') {
      expect(status).toBe('running');
      expect(host.activeService()).toEqual({ kind: 'device' });
    } else expect(status).not.toBe('running');
    expect(actions).toEqual(
      scenario === 'idle'
        ? ['drain', 'launch', 'hold']
        : scenario === 'wrong-successor'
          ? ['drain', 'launch']
          : scenario === 'busy'
            ? ['drain']
            : scenario === 'same'
              ? ['hold']
              : [],
    );
  },
);

test('OSS replacement of another build launches its successor on the service the drained host served', async () => {
  const version = '0.0.0-unknown';
  const buildId = 'a'.repeat(64);
  const configured = { kind: 'configured', server: 'https://selected.test' };
  const first = await serveBackgroundProcess(
    {
      [HOLD_REQUEST]: () => undefined,
      drain: () => {
        setImmediate(() => void endBackgroundProcess(first));
      },
    },
    version,
    'app',
    { slot: 'oss', service: configured, instance: 'first', buildId: 'b'.repeat(64) },
  );
  const launchedOrigins: (string | null | undefined)[] = [];
  const { host } = openingClient(
    (_trigger, expectation) => {
      const origin = expectation?.explicitOrigin;
      launchedOrigins.push(origin);
      void serveBackgroundProcess({ [HOLD_REQUEST]: () => undefined }, version, 'app', {
        slot: 'oss',
        service: origin ? { kind: 'configured', server: origin } : { kind: 'device' },
        instance: 'second',
        buildId,
      });
    },
    {},
    { version, replaceOtherVersion: true, expectation: { slot: 'oss', buildId } },
  );
  expect(await host.attach()).toBe('running');
  expect(launchedOrigins).toEqual([configured.server]);
  expect(host.activeService()).toEqual(configured);
});

test.for([
  { mode: 'configured', isPackaged: false },
  { mode: 'device', isPackaged: false },
  { mode: 'configured', isPackaged: true },
  { mode: 'device', isPackaged: true },
] as const)(
  'OSS retries the adopted $mode service and refuses a different successor (packaged $isPackaged)',
  async ({ mode, isPackaged }, { task }) => {
    const observe = observingWithin(task);
    paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
    ensurePrivateRunDir(paths);
    const version = '0.0.0-unknown';
    const buildId = 'd'.repeat(64);
    const configured = { kind: 'configured', server: 'https://selected.test' };
    const device = { kind: 'device' };
    const service = mode === 'configured' ? configured : device;
    const other = mode === 'configured' ? device : configured;
    const holds: string[] = [];
    const serve = (instance: string, serving = service) =>
      serveBackgroundProcess({ [HOLD_REQUEST]: () => holds.push(instance) }, version, 'app', {
        slot: 'oss',
        buildId,
        service: serving,
        instance,
      });
    const first = await serve('initial');
    const launches: DetachedLaunchRequest[] = [];
    const host = startCloudBackgroundHost({
      home,
      version,
      launch: {
        platform: 'linux',
        isPackaged,
        channel: 'oss',
        execPath: join(home, 'Electron'),
        cliMjsPath: join(home, 'cli.mjs'),
        expectation: { slot: 'oss', buildId },
        env: mode === 'device' ? { OK_CLOUD_ORIGIN: 'https://embedded.test' } : {},
      },
      forkDetachedLauncher: () => ({
        once: () => undefined,
        postMessage: (request) => launches.push(request),
        kill: () => true,
      }),
      showItemInFolder: () => undefined,
      iconSetting: { read: () => isPackaged, subscribe: () => () => undefined },
      answers: {
        promptFolder: async () => null,
        confirmSeedFolder: async () => false,
        updateFromCli: async () => null,
      },
      appBindings: () => [],
      mirrorBindings: () => undefined,
      currentPrincipal: () => null,
      logger: silent,
      startWaitMs: 0,
      reconnectMs: 60000,
    });
    teardown.push(async () => host.close());
    expect(await host.attached).toEqual({ kind: 'service', service });
    await vi.waitFor(() => expect(host.status()).toBe('running'), observe());
    expect(host.activeService()).toEqual(service);
    if (isPackaged) {
      await host.ensureUi();
      expect(launches).toHaveLength(2);
      for (const icon of launches) {
        expect(icon.args).toContain('--background');
        expect.soft(icon.env.OK_CLOUD_ORIGIN).toBe(mode === 'configured' ? configured.server : '');
        expect.soft(icon.env.OK_DESKTOP_HOST_DEVICE).toBe(mode === 'device' ? '1' : undefined);
      }
      launches.length = 0;
    }
    await endBackgroundProcess(first);
    await vi.waitFor(() => expect(launches).toHaveLength(1), observe());
    expect
      .soft(launches[0]?.env.OK_CLOUD_ORIGIN)
      .toBe(mode === 'configured' ? configured.server : '');
    if (mode === 'device') expect.soft(launches[0]?.env.OK_DESKTOP_HOST_DEVICE).toBe('1');
    const second = await serve('restored');
    expect(await host.attach()).toBe('running');
    expect(host.activeService()).toEqual(service);
    await endBackgroundProcess(second);
    await vi.waitFor(() => expect(launches).toHaveLength(2), observe());
    await serve('different', other);
    expect.soft(await host.attach()).toBe('unverified');
    expect.soft(host.activeService()).toBeUndefined();
    expect(holds).toEqual(['initial', 'restored']);
    expect(launches).toHaveLength(2);
  },
);

test('device attach becomes ready without importing or mirroring Cloud folders', async () => {
  const calls: string[] = [];
  const buildId = 'a'.repeat(64);
  const version = '0.0.0-unknown';
  await serveBackgroundProcess(
    {
      [HOLD_REQUEST]: () => calls.push('hold'),
      'import-bindings': () => calls.push('import'),
      'folder-states': () => calls.push('refresh'),
    },
    version,
    'app',
    { slot: 'oss', service: { kind: 'device' }, instance: 'dev', buildId },
  );
  const { host } = openingClient(
    () => calls.push('launch'),
    {},
    {
      version,
      expectation: { slot: 'oss', buildId },
      mirrorBindings: () => calls.push('mirror'),
    },
  );
  expect(await host.attach()).toBe('running');
  expect(host.activeService()).toEqual({ kind: 'device' });
  expect(calls).toEqual(['hold']);
});

test('the configured host receives every saved binding at import and mirroring retains dormant records', async () => {
  const active = {
    projectUrl: 'https://s.test/brains/current',
    folder: '/active',
    principalId: null,
  };
  const dormant = {
    projectUrl: 'https://b.test/brains/other',
    folder: '/other',
    principalId: null,
  };
  const buildId = 'e'.repeat(64);
  const version = '0.0.0-unknown';
  const imports: unknown[] = [];
  const mirrors: unknown[] = [];
  await serveBackgroundProcess(
    {
      [HOLD_REQUEST]: () => ({}),
      'import-bindings': (params) => {
        imports.push(params.bindings);
        return { imported: 0, carried: true };
      },
      'folder-states': () => [],
    },
    version,
    'app',
    {
      slot: 'oss',
      service: { kind: 'configured', server: 'https://s.test' },
      instance: 'configured',
      buildId,
    },
  );
  const { host } = openingClient(
    () => {},
    {},
    {
      version,
      expectation: { slot: 'oss', buildId },
      appBindings: () => [active, dormant],
      mirrorBindings: (bindings) => mirrors.push(bindings),
    },
  );
  expect(await host.attach()).toBe('running');
  expect(imports).toEqual([[active, dormant]]);
  expect(mirrors).toEqual([[dormant]]);
});

test('an OSS app whose first attach meets a discovery record it cannot read yet tries again on its reconnect', async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  mkdirSync(dirname(paths.discoveryPath), { recursive: true, mode: 0o700 });
  writeFileSync(paths.discoveryPath, '', { mode: 0o600 });
  const { host } = openingClient(
    () => {},
    {},
    { expectation: { slot: 'oss', buildId: 'a'.repeat(64) }, reconnectMs: 50 },
  );
  expect(await host.attach()).toBe('unverified');
  rmSync(paths.discoveryPath);
  await vi.advanceTimersByTimeAsync(50);
  expect(host.status()).not.toBe('unverified');
});

test('an OSS app whose first attach meets a discovery record it cannot read yet starts the host once the record clears', async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  mkdirSync(dirname(paths.discoveryPath), { recursive: true, mode: 0o700 });
  writeFileSync(paths.discoveryPath, '', { mode: 0o600 });
  const launches: AppLaunchTrigger[] = [];
  const { host } = openingClient(
    (trigger) => launches.push(trigger),
    {},
    { expectation: { slot: 'oss', buildId: 'a'.repeat(64) }, reconnectMs: 50 },
  );
  expect(await host.attach()).toBe('unverified');
  await vi.advanceTimersByTimeAsync(100);
  expect(launches).toEqual([]);
  rmSync(paths.discoveryPath);
  await vi.advanceTimersByTimeAsync(50);
  expect(launches).toEqual(['app']);
});

test('an OSS app whose discovery record stays unreadable warns once each time it enters that state, not on every reconnect', async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  mkdirSync(dirname(paths.discoveryPath), { recursive: true, mode: 0o700 });
  writeFileSync(paths.discoveryPath, '', { mode: 0o600 });
  const unverifiedWarnings: unknown[] = [];
  const { host } = openingClient(
    () => {},
    {},
    {
      expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
      reconnectMs: 50,
      logger: {
        ...silent,
        warn: (fields: unknown, message?: string) => {
          if (message === 'Could not verify the background process.')
            unverifiedWarnings.push(fields);
        },
      },
    },
  );
  expect(await host.attach()).toBe('unverified');
  await vi.advanceTimersByTimeAsync(250);
  expect(host.status()).toBe('unverified');
  expect(unverifiedWarnings).toHaveLength(1);
  rmSync(paths.discoveryPath);
  await vi.advanceTimersByTimeAsync(50);
  expect(host.status()).not.toBe('unverified');
  writeFileSync(paths.discoveryPath, '', { mode: 0o600 });
  await vi.advanceTimersByTimeAsync(250);
  expect(host.status()).toBe('unverified');
  expect(unverifiedWarnings).toHaveLength(2);
});

function startOssCloudHost(
  buildId: string,
  launches: DetachedLaunchRequest[] = [],
  explicitOrigin?: string,
  startWaitMs = 0,
  reconnectMs = 50,
) {
  const host = startCloudBackgroundHost({
    home,
    version: '0.0.0-unknown',
    launch: {
      platform: 'linux',
      isPackaged: false,
      channel: 'oss',
      execPath: join(home, 'Electron'),
      cliMjsPath: join(home, 'cli.mjs'),
      expectation: { slot: 'oss', buildId, explicitOrigin },
      env: {},
    },
    forkDetachedLauncher: () => ({
      once: () => undefined,
      postMessage: (request) => launches.push(request),
      kill: () => true,
    }),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: silent,
    startWaitMs,
    reconnectMs,
  });
  teardown.push(async () => host.close());
  return host;
}

describe('the service an OSS app opens its first window with', () => {
  const buildId = 'd'.repeat(64);
  const service = { kind: 'configured', server: 'https://selected.test' };
  const serveOss = (handlers: Readonly<Record<string, ControlHandler>> = {}) =>
    serveBackgroundProcess(handlers, '0.0.0-unknown', 'app', {
      slot: 'oss',
      buildId,
      service,
      instance: 'serving',
    });

  beforeEach(() => {
    paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
    ensurePrivateRunDir(paths);
  });

  test('waits through a background process that is still stopping and opens with the service of the one that follows', async () => {
    await serveOss();
    writeProcessRecord({ draining: true });
    const host = startOssCloudHost(buildId, [], undefined, 600_000);
    expect(await host.attach()).toBe('connecting');
    writeProcessRecord();
    expect(await host.attached).toEqual({ kind: 'service', service });
  });

  test('reports a background process that stays stopping past the start wait as not running', async ({
    task,
  }) => {
    await serveOss();
    writeProcessRecord({ draining: true });
    const host = startOssCloudHost(buildId, [], undefined, 100, 60_000);
    const decided = vi.fn();
    void host.attached.then(decided);
    await vi.waitFor(
      () =>
        expect(decided).toHaveBeenCalledWith({
          kind: 'unavailable',
          message: BACKGROUND_COPY.notRunningNote,
        }),
      observingWithin(task)(),
    );
  });

  test('keeps the service the first window opened with when its background process closes while importing folders', async ({
    task,
  }) => {
    const observe = observingWithin(task);
    const version = '0.0.0-unknown';
    const first = await serveBackgroundProcess(
      {
        'import-bindings': () => {
          setImmediate(() => void endBackgroundProcess(first));
          return new Promise<never>(() => undefined);
        },
      },
      version,
      'app',
      { slot: 'oss', buildId, service, instance: 'first' },
    );
    const { host } = openingClient(
      (_trigger, expectation) => {
        const origin = expectation?.explicitOrigin;
        void serveBackgroundProcess({}, version, 'app', {
          slot: 'oss',
          buildId,
          service: origin ? { kind: 'configured', server: origin } : { kind: 'device' },
          instance: 'relaunched',
        });
      },
      {},
      { version, expectation: { slot: 'oss', buildId }, reconnectMs: 50 },
    );
    expect(await host.serviceAtStart()).toEqual({ kind: 'service', service });
    await vi.waitFor(() => expect(host.status()).toBe('running'), observe());
    expect(host.activeService()).toEqual(service);
  });

  test('settles on the verified service without waiting for the background process to finish importing folders', async ({
    task,
  }) => {
    await serveOss({ 'import-bindings': () => new Promise<never>(() => undefined) });
    const host = startOssCloudHost(buildId);
    const decided = vi.fn();
    void host.attached.then(decided);
    await vi.waitFor(
      () => expect(decided).toHaveBeenCalledWith({ kind: 'service', service }),
      observingWithin(task)(),
    );
  });

  test('reports a background process that never comes up as not running once its start tries are spent', async () => {
    const launches: DetachedLaunchRequest[] = [];
    const host = startOssCloudHost(buildId, launches);
    expect(await host.attached).toEqual({
      kind: 'unavailable',
      message: BACKGROUND_COPY.notRunningNote,
    });
    expect(launches.length).toBeGreaterThan(1);
  });

  test('reports a background process serving another Cloud server than the one this app was opened for as a conflict', async () => {
    await serveOss();
    const host = startOssCloudHost(buildId, [], 'https://intended.test');
    expect(await host.attached).toEqual({ kind: 'conflict' });
  });
});
