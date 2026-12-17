import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  connectControlSocket,
  QUIT_REQUEST,
  QUIT_WINDOWS_ASK,
  readLaunchRequest,
  registerHostProcess,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { isProcessAlive } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { loadHostControl } from '../../commands/host-control.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import { readRegisteredProcessStart } from '../registry/host-registry.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const owned = vi.hoisted(() => ({
  aliases: [] as string[],
  closeAuth: null as Promise<void> | null,
  authClosing: null as (() => void) | null,
  reported: [] as { pid: number; kind: 'project-server'; project: string; startedAt: string }[],
  serving: [] as string[],
  stop: null as null | ((alias: string) => Promise<void>),
}));

vi.mock('../children/supervisor.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../children/supervisor.ts')>();
  return {
    ...original,
    createBrainSupervisor: (...args: Parameters<typeof original.createBrainSupervisor>) => {
      const created = original.createBrainSupervisor(...args);
      return {
        ...created,
        status: () => [
          ...created.status(),
          ...owned.aliases.map(
            (alias) => ({ alias, owner: 'adopted' }) as ReturnType<typeof created.status>[number],
          ),
          ...owned.serving.map(
            (alias) =>
              ({ alias, lockDir: alias, serving: 'running' }) as ReturnType<
                typeof created.status
              >[number],
          ),
        ],
        stop: async (lockDir: string) => {
          if (owned.stop === null || !owned.serving.includes(lockDir)) return created.stop(lockDir);
          await owned.stop(lockDir);
          return { kind: 'stopped' } as Awaited<ReturnType<typeof created.stop>>;
        },
        processes: () => [...created.processes(), ...owned.reported],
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
    close: async () => {
      owned.authClosing?.();
      await owned.closeAuth;
    },
  }),
}));

let hostHome: HostHome;
let host: BackgroundHost | undefined;
let held: ChildProcess[];

beforeEach(() => {
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  held = [];
  owned.aliases = [];
  owned.closeAuth = null;
  owned.authClosing = null;
  owned.reported = [];
  owned.serving = [];
  owned.stop = null;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (host) await host.stop('stop');
  host = undefined;
  for (const child of held)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  hostHome.remove();
});

async function startHost(kind: 'cli' | 'app' = 'cli'): Promise<BackgroundHost> {
  const started = await runBackgroundHost({
    kind,
    trigger: kind,
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`the host did not start: ${started}`);
  host = started;
  return started;
}

async function leftoverServer(brain: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.stdout.write('ready'); const owner = process.ppid; setInterval(() => { try { process.kill(owner, 0); } catch { process.exit(); } }, 500);",
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  held.push(child);
  await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
  const pid = child.pid ?? -1;
  registerHostProcess(hostHome.paths, {
    pid,
    kind: 'project-server',
    project: brain,
    projectRoot: null,
    hostPid: 2 ** 22 + 1,
    osStartedAt: readRegisteredProcessStart(pid),
    startedAt: new Date().toISOString(),
  });
  return child;
}

const ended = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null || !isProcessAlive(child.pid ?? -1);

test('a stop completes its host shutdown', async () => {
  const started = await startHost();
  await started.stop('stop');
  host = undefined;
  expect(await started.stopped).toBe('stop');
}, 60_000);

test.each(['quit', 'stop', 'update', 'bundle-replaced', 'idle'] as const)(
  'a %s stop leaves registered brain servers running',
  async (reason) => {
    const started = await startHost();
    const leftover = await leftoverServer('notes');
    await started.stop(reason);
    host = undefined;
    expect(ended(leftover)).toBe(false);
  },
  60_000,
);

test('ps leaves out a registered process the live host reports as its own child', async () => {
  await startHost();
  const reported = await leftoverServer('notes');
  const unreported = await leftoverServer('docs');
  owned.reported = [
    {
      pid: reported.pid ?? -1,
      kind: 'project-server',
      project: 'notes',
      startedAt: new Date().toISOString(),
    },
  ];
  const control = await loadHostControl(hostHome.home, PACKAGE_VERSION, () =>
    Promise.reject(new Error('the host is already running')),
  );
  const leftovers = await control.leftovers();
  if (!('found' in leftovers))
    throw new Error(`leftovers were undetermined: ${leftovers.undetermined}`);
  const pids = leftovers.found.map((entry) => entry.pid);
  expect(pids).toContain(unreported.pid);
  expect(pids).not.toContain(reported.pid);
}, 60_000);

test('stop all keeps the brains it stopped and tells the ones it never asked from the one in flight when the host ends mid-run', async () => {
  const started = await startHost();
  owned.serving = ['notes', 'docs', 'wiki'];
  owned.reported = owned.serving.map((brain, index) => ({
    pid: 2 ** 22 + 10 + index,
    kind: 'project-server',
    project: brain,
    startedAt: new Date().toISOString(),
  }));
  owned.stop = async (alias) => {
    if (alias === 'docs') await started.stop('quit');
    else owned.serving = owned.serving.filter((entry) => entry !== alias);
  };
  const control = await loadHostControl(hostHome.home, PACKAGE_VERSION, () =>
    Promise.reject(new Error('the host is already running')),
  );
  const outcome = await control.stopAll();
  host = undefined;
  if (!('stopped' in outcome)) throw new Error(`stop all did not answer: ${String(outcome)}`);
  expect(outcome.stopped).toEqual([{ brain: 'notes', forced: false }]);
  expect(outcome.left.map((entry) => entry.brain)).toEqual(['docs', 'wiki']);
  expect(outcome.left[0]?.reason).not.toBe(outcome.left[1]?.reason);
  expect(outcome.left[1]?.reason).toMatch(/^it was not asked to stop: /);
}, 60_000);

test.each([
  { name: 'Stop', kind: 'stop', params: {}, reason: 'stop', reply: null, withdrawsStart: false },
  {
    name: 'Quit',
    kind: QUIT_REQUEST,
    params: { by: 'menu' },
    reason: 'quit',
    reply: { outcome: 'quitting' },
    withdrawsStart: true,
  },
] as const)(
  'a late accepted $name ends an update stop for its own reason and leaves every brain server running',
  async ({ kind, params, reason, reply, withdrawsStart }) => {
    const started = await startHost('app');
    async function child(brain: string) {
      const processChild = spawn(
        process.execPath,
        [
          '-e',
          "process.stdin.resume();process.stdin.on('end',()=>process.exit());process.stdout.write('ready');",
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      held.push(processChild);
      await new Promise<void>((resolve) => processChild.stdout?.once('data', () => resolve()));
      if (processChild.pid === undefined) throw new Error('The child did not start');
      registerHostProcess(hostHome.paths, {
        pid: processChild.pid,
        kind: 'project-server',
        project: brain,
        projectRoot: null,
        hostPid: brain === 'notes' ? process.pid : 2 ** 22 + 1,
        osStartedAt: readRegisteredProcessStart(processChild.pid),
        startedAt: new Date().toISOString(),
      });
      return processChild;
    }
    const active = await child('notes');
    const leftover = await child('docs');
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    owned.authClosing = entered.resolve;
    owned.closeAuth = released.promise;
    const control = await connectControlSocket(started.paths.controlSocketPath, {
      client: 'cli',
      version: 'test',
    });
    writeLaunchRequest(hostHome.paths, { trigger: 'login' });
    const updating = started.stop('update');
    try {
      await entered.promise;
      expect(await control.request(kind, params)).toEqual(reply);
      released.resolve();
      await updating;
      expect(await started.stopped).toBe(reason);
      expect(ended(active)).toBe(false);
      expect(ended(leftover)).toBe(false);
      expect(existsSync(hostHome.paths.launchRequestPath)).toBe(!withdrawsStart);
    } finally {
      released.resolve();
      control.close();
    }
  },
  20_000,
);

test.each([
  { name: 'Quit', kind: QUIT_REQUEST, params: { by: 'tray' }, reason: 'quit' },
  { name: 'Uninstall stop', kind: 'stop', params: { quit: true }, reason: 'stop' },
] as const)(
  'an accepted $name withdraws a start asked for while the process ran, so no later start is taken for it',
  async ({ kind, params, reason }) => {
    const started = await startHost('app');
    writeLaunchRequest(hostHome.paths, { trigger: 'login' });
    expect(readLaunchRequest(hostHome.paths)).toMatchObject({ trigger: 'login' });
    const control = await connectControlSocket(started.paths.controlSocketPath, {
      client: 'cli',
      version: 'test',
    });
    try {
      await control.request(kind, params);
      expect(await started.stopped).toBe(reason);
    } finally {
      control.close();
    }
    expect(existsSync(hostHome.paths.launchRequestPath)).toBe(false);
  },
  20_000,
);

test.each([
  {
    answer: 'agreed',
    reply: { outcome: 'quitting' },
    announcedReasons: ['stop', 'quit'],
    stoppedFor: 'quit',
  },
  {
    answer: 'stayed',
    reply: { outcome: 'stayed' },
    announcedReasons: ['stop'],
    stoppedFor: 'stop',
  },
] as const)(
  'a Quit that meets a stop already announced asks the app’s windows, and when they answer $answer the stop ends for $stoppedFor',
  async ({ answer, reply, announcedReasons, stoppedFor }) => {
    const started = await startHost('app');
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    owned.authClosing = entered.resolve;
    owned.closeAuth = released.promise;
    const app = await connectControlSocket(started.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    const asked: string[] = [];
    app.answer((kind) => {
      asked.push(kind);
      return kind === QUIT_WINDOWS_ASK ? { answer } : null;
    });
    const control = await connectControlSocket(started.paths.controlSocketPath, {
      client: 'cli',
      version: 'test',
    });
    const announced: unknown[] = [];
    const closed = Promise.withResolvers<void>();
    control.onClose(closed.resolve);
    await control.subscribe(['menu'], (_topic, event) => {
      if (event.kind === 'stopping') announced.push(event.reason);
    });
    const stopping = started.stop('stop');
    try {
      await entered.promise;
      expect(await control.request(QUIT_REQUEST, { by: 'menu' })).toEqual(reply);
      expect(asked).toEqual([QUIT_WINDOWS_ASK]);
      released.resolve();
      await stopping;
      await closed.promise;
      expect(announced).toEqual(announcedReasons);
      expect(await started.stopped).toBe(stoppedFor);
    } finally {
      released.resolve();
      control.close();
      app.close();
    }
  },
);
