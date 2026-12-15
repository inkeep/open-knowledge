import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test } from 'vitest';
import { BACKGROUND_START_TRIES } from '../start-tries.ts';
import {
  closeActionFor,
  createTrayHostConnector,
  type HostStopReason,
  parseHostStopReason,
  type TrayLaunchOutcome,
  type TrayLaunchTrigger,
} from './host-connector.ts';
import { createTrayLauncher } from './tray-launcher.ts';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function rig(
  options: {
    allowLaunch?: () => boolean;
    launchStartsHost?: boolean;
    refusal?: TrayLaunchOutcome;
    closesDuringSetup?: { client: number; setup: 'finishes' | 'fails' };
  } = {},
) {
  let running = false;
  let next = 0;
  const launched: TrayLaunchTrigger[] = [];
  const adopted: number[] = [];
  let unavailable = 0;
  const causes: unknown[] = [];
  const connector = createTrayHostConnector<number>({
    confirm: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return running ? ++next : null;
    },
    launch: (trigger) => {
      if (options.allowLaunch && !options.allowLaunch()) return options.refusal ?? 'refused';
      launched.push(trigger);
      running = options.launchStartsHost ?? true;
      return 'launched';
    },
    launchEnded: () => undefined,
    launchLimitCause: () => 'never-started',
    resetLaunches: () => undefined,
    adopt: async (client) => {
      adopted.push(client);
      const closes = options.closesDuringSetup;
      if (closes?.client !== client) return;
      running = false;
      const setup =
        closes.setup === 'fails'
          ? Promise.reject(new Error('Control socket closed.'))
          : Promise.resolve();
      void connector.closed();
      await setup;
    },
    unavailable: (cause?: unknown) => {
      unavailable += 1;
      causes.push(cause);
    },
    startWaitMs: 200,
    pollMs: 5,
  });
  return {
    connector,
    launched,
    adopted,
    unavailable: () => unavailable,
    causes,
    hostExits: () => {
      running = false;
    },
    hostStarts: () => {
      running = true;
    },
  };
}

test('overlapping connects share one attempt and adopt one connection', async () => {
  const { connector, launched, adopted } = rig();
  await Promise.all([
    connector.connect('login'),
    connector.connect(null),
    connector.connect('app'),
  ]);
  expect(launched).toEqual(['login']);
  expect(adopted).toHaveLength(1);
});

test('a launch request while a requested stop drains starts the host once after the connection closes', async () => {
  const { connector, launched, adopted, hostExits } = rig();
  await connector.connect('login');
  connector.stopping('stop');
  await connector.connect('app');
  expect(launched).toEqual(['login']);
  hostExits();
  await connector.closed();
  expect(launched).toEqual(['login', 'app']);
  expect(adopted).toHaveLength(2);
});

test('after a requested stop with no launch request, the host stays down until something asks for it', async () => {
  const { connector, launched, adopted, unavailable, hostExits } = rig();
  await connector.connect('login');
  connector.stopping('stop');
  hostExits();
  await connector.closed();
  expect(launched).toEqual(['login']);
  expect(unavailable()).toBe(1);
  await connector.connect(null);
  expect(launched).toEqual(['login']);
  await connector.connect('app');
  expect(launched).toEqual(['login', 'app']);
  expect(adopted).toHaveLength(2);
});

test('a launch request while the host is healthy does nothing and does not linger into a later stop', async () => {
  const { connector, launched, unavailable, hostExits } = rig();
  await connector.connect('login');
  await connector.connect('app');
  connector.stopping('stop');
  hostExits();
  await connector.closed();
  expect(launched).toEqual(['login']);
  expect(unavailable()).toBe(1);
});

test('an unexpected close relaunches the host from the menu trigger', async () => {
  const { connector, launched, hostExits } = rig();
  await connector.connect('login');
  hostExits();
  await connector.closed();
  expect(launched).toEqual(['login', 'menu']);
});

test.each(['finishes', 'fails'] as const)(
  'a connection that closes while the tray is still setting it up is checked again and the host relaunched when its setup %s',
  async (setup) => {
    const { connector, launched, adopted } = rig({ closesDuringSetup: { client: 1, setup } });
    await expect(connector.connect('login')).resolves.toBeUndefined();
    expect(launched).toEqual(['login', 'menu']);
    expect(adopted).toEqual([1, 2]);
  },
);

test.each(['update', 'bundle-replaced', 'replaced'] as const)(
  'after a close announced as %s, a process that already answers is adopted with no start of its own',
  async (reason) => {
    const { connector, launched, adopted, hostExits, hostStarts } = rig();
    await connector.connect('login');
    connector.stopping(reason);
    hostExits();
    const closing = connector.closed();
    hostStarts();
    await closing;
    expect(launched).toEqual(['login']);
    expect(adopted).toHaveLength(2);
  },
);

test.each(['bundle-replaced', 'replaced'] as const)(
  'after a close announced as %s, the tray starts the process at once from the menu trigger, with no wait for another to come up',
  async (reason) => {
    const { connector, launched, adopted, causes, hostExits } = rig();
    await connector.connect('login');
    connector.stopping(reason);
    hostExits();
    await connector.closed();
    expect(causes).toEqual([]);
    expect(launched).toEqual(['login', 'menu']);
    expect(adopted).toHaveLength(2);
  },
);

test('after a close announced as update, the tray starts nothing, not even a start asked for during the drain, and adopts the next host that answers', async () => {
  const { connector, launched, adopted, causes, hostExits, hostStarts } = rig();
  await connector.connect('login');
  connector.stopping('update');
  await connector.connect('menu');
  hostExits();
  await connector.closed();
  await connector.connect(null);
  expect(launched).toEqual(['login']);
  expect(causes).toEqual(['not-running', 'not-running']);
  hostStarts();
  await connector.connect(null);
  expect(launched).toEqual(['login']);
  expect(adopted).toHaveLength(2);
});

test('a launch the limiter refuses leaves the tray showing the host as unavailable', async () => {
  const { connector, launched, unavailable } = rig({ allowLaunch: () => false });
  await connector.connect('app');
  expect(launched).toEqual([]);
  expect(unavailable()).toBe(1);
});

test('the move to unavailable names whether no host was asked for, the launch was refused or the start timed out', async () => {
  const quiet = rig();
  await quiet.connector.connect(null);
  const refused = rig({ allowLaunch: () => false });
  await refused.connector.connect('app');
  let silentLaunches = 0;
  const silent = rig({ launchStartsHost: false, allowLaunch: () => silentLaunches++ === 0 });
  await silent.connector.connect('app');
  const newer = rig({ allowLaunch: () => false, refusal: 'newer-host' });
  await newer.connector.connect('app');
  expect([...quiet.causes, ...refused.causes, ...silent.causes, ...newer.causes]).toEqual([
    'not-running',
    'launch-refused',
    'start-timeout',
    'launch-refused',
    'newer-host',
  ]);
});

test('each announced stop reason decides whether the tray relaunches, leaves the start to the app or stays down', () => {
  const reasons: readonly (HostStopReason | undefined)[] = [
    undefined,
    'stop',
    'signal',
    'update',
    'bundle-replaced',
    'replaced',
    'idle',
  ];
  expect(reasons.map((reason) => [reason, closeActionFor(reason)])).toEqual([
    [undefined, 'relaunch'],
    ['stop', 'stay-down'],
    ['signal', 'relaunch'],
    ['update', 'leave-to-app'],
    ['bundle-replaced', 'relaunch'],
    ['replaced', 'relaunch'],
    ['idle', 'relaunch'],
  ]);
});

test('only the host stop reasons the tray knows are admitted', () => {
  expect(
    ['stop', 'signal', 'update', 'bundle-replaced', 'replaced', 'something-new', '', null, 3].map(
      parseHostStopReason,
    ),
  ).toEqual(['stop', 'signal', 'update', 'bundle-replaced', 'replaced', null, null, null, null]);
});

test('an end by a signal relaunches the host from the menu trigger, as an unexpected close does', async () => {
  const { connector, launched, adopted, hostExits } = rig();
  await connector.connect('login');
  connector.stopping('signal');
  hostExits();
  await connector.closed();
  expect(launched).toEqual(['login', 'menu']);
  expect(adopted).toHaveLength(2);
});

function limitedRig(options: { launchStartsHost?: boolean; spawned?: () => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-connector-'));
  homes.push(home);
  const spawned: TrayLaunchTrigger[] = [];
  const causes: unknown[] = [];
  let answering = false;
  const launcher = createTrayLauncher({
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
    spawnHost: (trigger) => {
      spawned.push(trigger);
      options.spawned?.();
      if (options.launchStartsHost) answering = true;
    },
    now: () => Date.UTC(2026, 9, 15, 12),
    log: () => undefined,
  });
  const connector = createTrayHostConnector<number>({
    confirm: async () => (answering ? 1 : null),
    launch: launcher.launch,
    launchEnded: launcher.ended,
    launchLimitCause: launcher.limitCause,
    resetLaunches: launcher.reset,
    adopt: async () => undefined,
    unavailable: (cause) => causes.push(cause),
    startWaitMs: 20,
    pollMs: 5,
  });
  return {
    connector,
    spawned,
    causes,
    answers: () => {
      answering = true;
    },
    hostExits: () => {
      answering = false;
    },
  };
}

const FAILED_TRIES = Array.from({ length: BACKGROUND_START_TRIES }, () => 'start-timeout');

test('a start that brings no process up is tried again until the launch limit refuses one, and then the tray has stopped trying', async () => {
  const t = limitedRig();
  await t.connector.connect('login');
  expect(t.spawned).toEqual(['login', 'menu', 'menu']);
  expect(t.causes).toEqual([...FAILED_TRIES, 'launch-refused']);
  expect(t.connector.stoppedTrying()).toBe('never-started');
  await t.connector.connect(null);
  expect(t.spawned).toHaveLength(BACKGROUND_START_TRIES);
  expect(t.connector.stoppedTrying()).toBe('never-started');
});

test('a process that comes up and keeps ending is started again until the launch limit refuses one, and then the tray has stopped trying because it kept stopping', async () => {
  const t = limitedRig({ launchStartsHost: true });
  await t.connector.connect('login');
  for (let crash = 0; crash < BACKGROUND_START_TRIES; crash += 1) {
    t.hostExits();
    await t.connector.closed();
  }
  expect(t.spawned).toEqual(['login', 'menu', 'menu']);
  expect(t.causes).toEqual(['launch-refused']);
  expect(t.connector.stoppedTrying()).toBe('kept-stopping');
});

function rigAnsweringOnSpawns(answeringSpawns: readonly number[]) {
  let spawns = 0;
  const t = limitedRig({
    spawned: () => {
      spawns += 1;
      if (answeringSpawns.includes(spawns)) t.answers();
    },
  });
  return t;
}

test('when two starts never answered and the third came up and ended unexpectedly once, the tray has stopped trying because the process did not start', async () => {
  const t = rigAnsweringOnSpawns([3]);
  await t.connector.connect('login');
  t.hostExits();
  await t.connector.closed();
  expect(t.spawned).toEqual(['login', 'menu', 'menu']);
  expect(t.causes).toEqual(['start-timeout', 'start-timeout', 'launch-refused']);
  expect(t.connector.stoppedTrying()).toBe('never-started');
});

test('when two starts came up and ended unexpectedly and the third never answered, the tray has stopped trying because the process kept stopping', async () => {
  const t = rigAnsweringOnSpawns([1, 2]);
  await t.connector.connect('login');
  t.hostExits();
  await t.connector.closed();
  t.hostExits();
  await t.connector.closed();
  expect(t.spawned).toEqual(['login', 'menu', 'menu']);
  expect(t.causes).toEqual(['start-timeout', 'launch-refused']);
  expect(t.connector.stoppedTrying()).toBe('kept-stopping');
});

test('Restart resets the launch limit and begins three more tries as the user start, and a process that answers ends the stop', async () => {
  const t = limitedRig();
  await t.connector.connect('login');
  t.spawned.length = 0;
  t.causes.length = 0;
  const again = t.connector.tryAgain();
  expect(t.connector.stoppedTrying()).toBeNull();
  await again;
  expect(t.spawned).toEqual(['user', 'user', 'user']);
  expect(t.causes).toEqual([...FAILED_TRIES, 'launch-refused']);
  expect(t.connector.stoppedTrying()).toBe('never-started');
  t.answers();
  await t.connector.connect(null);
  expect(t.connector.stoppedTrying()).toBeNull();
});

test.each([undefined, 'signal', 'idle', 'stop', 'update'] as const)(
  'once restarts are held, a close after a %s end starts nothing',
  async (reason) => {
    const { connector, launched, hostExits } = rig();
    await connector.connect('login');
    connector.holdRestarts();
    if (reason !== undefined) connector.stopping(reason);
    hostExits();
    await connector.closed();
    expect(launched).toEqual(['login']);
  },
);

test('once restarts are held, a start that brings no process up is not tried again', async () => {
  const t = limitedRig({ spawned: () => t.connector.holdRestarts() });
  await t.connector.connect('login');
  expect(t.spawned).toEqual(['login']);
  expect(t.causes).toEqual(['start-timeout']);
});

test('restarts held while a queued restart waits on the ownership check start nothing', async () => {
  const { connector, launched, hostExits } = rig();
  await connector.connect('login');
  hostExits();
  const closing = connector.closed();
  connector.holdRestarts();
  await closing;
  expect(launched).toEqual(['login']);
});

test('once restarts are held, a later start request such as an exited child replaying a refused start starts nothing', async () => {
  const { connector, launched, hostExits } = rig();
  await connector.connect('login');
  connector.holdRestarts();
  hostExits();
  await connector.closed();
  await connector.connect('menu');
  expect(launched).toEqual(['login']);
});

test.each(['stopping', 'unverified', 'newer-host'] as const)(
  'a start refused while the owner is %s stays owed and goes ahead on a later ownership check that allows it',
  async (refusal) => {
    let draining = true;
    const { connector, launched, adopted } = rig({ allowLaunch: () => !draining, refusal });
    await connector.connect('menu');
    expect(launched).toEqual([]);
    await connector.connect(null);
    expect(launched).toEqual([]);
    draining = false;
    await connector.connect(null);
    expect(launched).toEqual(['menu']);
    expect(adopted).toHaveLength(1);
  },
);

test('a start owed behind a draining owner is cancelled once restarts are held', async () => {
  let draining = true;
  const { connector, launched } = rig({ allowLaunch: () => !draining, refusal: 'stopping' });
  await connector.connect('menu');
  connector.holdRestarts();
  draining = false;
  await connector.connect(null);
  expect(launched).toEqual([]);
});

test('a start owed behind a draining owner ends when a host is adopted', async () => {
  let draining = true;
  const { connector, launched, hostStarts, hostExits } = rig({
    allowLaunch: () => !draining,
    refusal: 'stopping',
  });
  await connector.connect('menu');
  hostStarts();
  await connector.connect(null);
  draining = false;
  connector.stopping('stop');
  hostExits();
  await connector.closed();
  expect(launched).toEqual([]);
});
