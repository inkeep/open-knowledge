import { existsSync } from 'node:fs';
import {
  type ControlClient,
  connectControlSocket,
  HOLD_REQUEST,
  ICON_CLOSE_ASK,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createBackgroundHostClient } from '../../../../desktop/src/main/background/client/host-client.ts';
import { BackgroundHostDrainError } from '../../../../desktop/src/main/background/client/update-drain.ts';
import { createUpdatePreparation } from '../../../../desktop/src/main/update-preparation.ts';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import { createHostHome, type HostHome } from '../testing/host-process.test-helper.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const retention = vi.hoisted(() => ({
  held: false,
  closes: 0,
  starts: 0,
  preparation: null as Promise<void> | null,
  entered: null as (() => void) | null,
  supervisorClosing: null as (() => void) | null,
  supervisorRelease: null as Promise<void> | null,
}));

vi.mock('../children/supervisor.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../children/supervisor.ts')>();
  return {
    ...original,
    createBrainSupervisor: (...args: Parameters<typeof original.createBrainSupervisor>) => {
      const created = original.createBrainSupervisor(...args);
      return {
        ...created,
        async close() {
          retention.supervisorClosing?.();
          await retention.supervisorRelease;
          await created.close();
        },
      };
    },
  };
});

vi.mock('../auth/host-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/host-auth.ts')>()),
  startHostCloudAuth: async () => ({
    frontDoor: {
      onAccountChange: () => () => undefined,
      onSignedInAccountChange: () => () => undefined,
    },
    cloudReachable: async () => ({ reachable: true }),
    keyringService: 'test',
    handlers: {},
    connectionClosed: () => undefined,
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

vi.mock('../sync/sync.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../sync/sync.ts')>();
  const { FolderShutdownHeldError } = await import('@inkeep/openknowledge-daemon/bindings');
  return {
    ...original,
    startHostSync: (options: Parameters<typeof original.startHostSync>[0]) => {
      retention.starts++;
      const created = original.startHostSync(options);
      return {
        ...created,
        async prepareClose() {
          retention.entered?.();
          await retention.preparation;
          if (retention.held) throw new FolderShutdownHeldError();
          await created.prepareClose();
        },
        async close() {
          retention.closes++;
          await created.close();
        },
      };
    },
  };
});

let home: HostHome;
let host: BackgroundHost | undefined;
let client: ControlClient | undefined;

beforeEach(() => {
  home = createHostHome();
  retention.held = false;
  retention.closes = 0;
  retention.starts = 0;
  retention.preparation = null;
  retention.entered = null;
  retention.supervisorClosing = null;
  retention.supervisorRelease = null;
});

afterEach(async () => {
  retention.held = false;
  retention.supervisorRelease = null;
  await host?.stop('stop');
  client?.close();
  client = undefined;
  host = undefined;
  home.remove();
});

async function start() {
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    channel: 'cloud',
    home: home.home,
    ...inProcessHost(home.home),
    port: 0,
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`The host did not start: ${started}`);
  host = started;
  expect(retention.starts).toBe(1);
  client = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  return { host: started, client };
}

test('a recovery hold refuses background shutdown while control and status ownership remain available', async () => {
  const running = await start();
  retention.held = true;
  await expect(running.host.stop('update')).rejects.toMatchObject({
    name: 'FolderShutdownHeldError',
  });
  expect(retention.closes).toBe(0);
  expect(existsSync(running.host.paths.discoveryPath)).toBe(true);
  expect(await running.client.request('status')).toMatchObject({ pid: process.pid });
  retention.held = false;
  await running.host.stop('update');
  expect(retention.closes).toBe(1);
});

test('a refused control stop reports busy and leaves the process serving', async () => {
  const running = await start();
  retention.held = true;
  await expect(running.client.request('stop', {}, { timeoutMs: 2_000 })).rejects.toMatchObject({
    code: 'busy',
    message: expect.stringContaining('unsaved'),
  });
  expect(await running.client.request('status')).toMatchObject({ pid: process.pid });
  expect(retention.closes).toBe(0);
});

test('a refused uninstall stop does not close connected icons on a later plain stop', async () => {
  const running = await start();
  const icon = await connectControlSocket(running.host.paths.controlSocketPath, {
    client: 'tray',
    version: PACKAGE_VERSION,
  });
  const asked: string[] = [];
  icon.answer((kind) => {
    asked.push(kind);
    if (kind === ICON_CLOSE_ASK) setImmediate(() => icon.close());
    return {};
  });
  await icon.request(HOLD_REQUEST, {});
  expect(asked).toEqual([]);
  try {
    retention.held = true;
    await expect(
      running.client.request('stop', { quit: true }, { timeoutMs: 2_000 }),
    ).rejects.toMatchObject({ code: 'busy' });
    retention.held = false;
    await running.client.request('stop', {}, { timeoutMs: 2_000 });
    await running.host.stopped;
    expect(asked).toEqual([]);
  } finally {
    icon.close();
  }
});

test('independent stop requesters share preparation and each receive acceptance', async () => {
  const running = await start();
  const second = await connectControlSocket(running.host.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const entered = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  retention.preparation = prepared.promise;
  retention.entered = entered.resolve;
  try {
    const first = running.client.request('stop');
    await entered.promise;
    const joined = second.request('stop');
    const results = Promise.allSettled([first, joined]);
    await expect(second.request('status')).resolves.toMatchObject({ pid: process.pid });
    prepared.resolve();
    expect(await results).toEqual([
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: null },
    ]);
    await running.host.stopped;
    expect(retention.closes).toBe(1);
  } finally {
    prepared.resolve();
    second.close();
  }
});

test('a held host refuses the desktop update gate before cleanup and succeeds after storage recovery', async () => {
  const running = await start();
  const app = createBackgroundHostClient({
    paths: running.host.paths,
    version: 'test',
    launch() {},
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings() {},
    currentPrincipal: () => null,
    currentCredential: () => null,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const blocked = vi.fn();
  const quit = vi.fn();
  const gate = createUpdatePreparation({
    selected: () => true,
    postponeQuit: () => false,
    unexpectedFailure() {},
    prepare: async () => {
      try {
        await app.drainForUpdate();
        return undefined;
      } catch (error) {
        return error instanceof BackgroundHostDrainError && error.reason === 'recovery-held'
          ? 'cloud-recovery-held'
          : 'cloud-drain-incomplete';
      }
    },
    restore: () => app.resumeAfterUpdate(),
    blocked,
    quit,
    defer: (callback) => setImmediate(callback),
  });
  try {
    expect(await app.attach()).toBe('running');
    retention.held = true;
    const event = { preventDefault: vi.fn() };
    expect(gate.beforeQuit(event)).toBe(true);
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledWith('cloud-recovery-held'));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    expect(retention.closes).toBe(0);
    expect(await running.client.request('status')).toMatchObject({ pid: process.pid });
    retention.held = false;
    gate.beforeQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(await running.host.stopped).toBe('update');
    expect(retention.closes).toBe(1);
  } finally {
    app.close();
  }
});

test('an accepted update drain waits for gateway ownership release after the socket closes', async () => {
  const running = await start();
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  retention.supervisorClosing = closing.resolve;
  retention.supervisorRelease = release.promise;
  const app = createBackgroundHostClient({
    paths: running.host.paths,
    version: 'test',
    launch() {},
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings() {},
    currentPrincipal: () => null,
    currentCredential: () => null,
    logger: { info() {}, warn() {}, error() {} },
  });
  const socketClosed = new Promise<void>((resolve) => running.client.onClose(resolve));
  let drained = false;
  let draining: Promise<void> | undefined;
  try {
    expect(await app.attach()).toBe('running');
    draining = app.drainForUpdate().then(() => {
      drained = true;
    });
    await closing.promise;
    await socketClosed;
    await vi.waitFor(() => expect(app.status()).toBe('connecting'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(drained).toBe(false);
    release.resolve();
    await draining;
    expect(drained).toBe(true);
    expect(await running.host.stopped).toBe('update');
  } finally {
    release.resolve();
    await draining;
    app.close();
  }
});

test('an update drain that times out after the socket closes leaves the app bringing the background process back', async () => {
  const running = await start();
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  retention.supervisorClosing = closing.resolve;
  retention.supervisorRelease = release.promise;
  const app = createBackgroundHostClient({
    paths: running.host.paths,
    version: 'test',
    launch() {},
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings() {},
    currentPrincipal: () => null,
    currentCredential: () => null,
    logger: { info() {}, warn() {}, error() {} },
  });
  const published: string[] = [];
  try {
    expect(await app.attach()).toBe('running');
    app.onStatus((status) => published.push(status));
    const draining = app.drainForUpdate(5_000);
    const refusal = expect(draining).rejects.toMatchObject({
      name: 'BackgroundHostDrainError',
      reason: 'incomplete',
      category: 'timeout',
    });
    await closing.promise;
    await vi.waitFor(() => expect(app.status()).toBe('connecting'));
    await refusal;
    expect({ current: app.status(), published }).toEqual({
      current: 'connecting',
      published: ['connecting'],
    });
  } finally {
    release.resolve();
    app.close();
  }
  expect(await running.host.stopped).toBe('update');
});
