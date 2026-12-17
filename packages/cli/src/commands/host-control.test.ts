import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  backgroundHostPaths,
  ControlError,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  registerHostProcess,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createGatewayClient } from '../background-host/host/gateway-client.ts';
import { readRegisteredProcessStart } from '../background-host/registry/host-registry.ts';
import {
  createHostHome,
  startHostProcess,
} from '../background-host/testing/host-process.test-helper.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import { requireNativeConfigModule } from '../native/load-native-config.ts';
import { stopAgainLater } from './host.ts';
import { loadFolderSyncControl, loadHostControl, readFolderListing } from './host-control.ts';

const owner = vi.hoisted(() => ({ answers: [] as unknown[] }));
const native = vi.hoisted(() => ({ addon: undefined as unknown }));

vi.mock('../native/load-native-config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native/load-native-config.ts')>();
  return {
    ...actual,
    requireNativeConfigModule: vi.fn(
      (...args: Parameters<typeof actual.requireNativeConfigModule>) =>
        native.addon === undefined ? actual.requireNativeConfigModule(...args) : native.addon,
    ),
  };
});

vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return {
    ...actual,
    inspectGatewayOwner: vi.fn((...args: Parameters<typeof actual.inspectGatewayOwner>) => {
      if (owner.answers.length === 0) return actual.inspectGatewayOwner(...args);
      const answer = owner.answers.shift() as {
        kind: string;
        discovery?: { pid: number; draining?: boolean };
      };
      if (answer.discovery?.draining === true && args[1].readWhileDraining !== true)
        return Promise.resolve({ kind: 'stopping', pid: answer.discovery.pid });
      return Promise.resolve(answer);
    }),
  };
});

afterEach(() => {
  owner.answers = [];
  native.addon = undefined;
});

function onWindowsWithStartReader(addon: unknown): void {
  const platform = process.platform;
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  native.addon = addon;
}

const addonMissing = null;
const addonRefusingTheQuery = {
  readProcessStart: () => {
    throw new Error('Access is denied. (os error 5)');
  },
};
const addonReadingAStartBeforeTheRecord = { readProcessStart: () => Date.now() - 60_000 };

function liveStandInProcess(): number {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(0); } }, 200);`,
    ],
    { stdio: 'ignore', env: {} },
  );
  onTestFinished(() => {
    child.kill();
  });
  if (child.pid === undefined) throw new Error('The stand-in background process did not start.');
  return child.pid;
}

const RESTORE_THE_READER =
  'Reinstall OpenKnowledge to restore the Windows component that verifies process identity.';
const RETRY_FROM_AN_ACCOUNT =
  'The Windows component loaded but the operating system refused the query, so reinstalling will not help; retry from an account that can inspect that process.';
const OTHER_CONTROL_SOCKET = 'Its discovery record names a different control socket.';

function hostHomeListingAnotherControlSocket(pid: number): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(brainCliProduct(), home);
  ensurePrivateRunDir(paths);
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid,
      port: 24819,
      url: 'http://127.0.0.1:24819',
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: join(home, 'another-host.sock'),
    }),
    { mode: 0o600 },
  );
  return home;
}

function hostHomeRecordingABrainItsBackgroundProcessRuns(hostRegistered = true) {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(brainCliProduct(), home);
  ensurePrivateRunDir(paths);
  const hostPid = liveStandInProcess();
  const servingPid = liveStandInProcess();
  const startingPid = liveStandInProcess();
  const startedAt = new Date().toISOString();
  if (hostRegistered)
    registerHostProcess(paths, {
      pid: hostPid,
      kind: 'gateway-host',
      hostPid,
      osStartedAt: readRegisteredProcessStart(hostPid),
      startedAt,
    });
  registerHostProcess(paths, {
    pid: servingPid,
    kind: 'project-server',
    project: 'notes',
    projectRoot: null,
    hostPid,
    osStartedAt: readRegisteredProcessStart(servingPid),
    startedAt,
  });
  registerHostProcess(paths, {
    pid: startingPid,
    kind: 'project-server',
    project: 'docs',
    projectRoot: null,
    hostPid,
    osStartedAt: null,
    startedAt,
  });
  return { home, hostPid, servingPid, startingPid };
}

function ownerReportingOnlyItself(pid: number) {
  const startedAt = '2026-01-01T00:00:00.000Z';
  return {
    kind: 'owner',
    discovery: { pid, startedAt },
    control: {
      request: (kind: string) =>
        kind === 'processes'
          ? Promise.resolve([{ pid, kind: 'gateway-host', startedAt }])
          : Promise.reject(new Error(`Unexpected request ${kind}.`)),
      close: () => undefined,
    },
  };
}

function drainingOwner(pid: number, failure: Error) {
  return {
    kind: 'owner',
    discovery: { pid, startedAt: '2026-01-01T00:00:00.000Z', draining: true },
    control: {
      request: (kind: string) =>
        kind === 'status' ? Promise.resolve({}) : Promise.reject(failure),
      close: () => undefined,
    },
  };
}

test('a folder listing reads the sync state the background process sends, and marks what it cannot read', () => {
  const state: CloudFolderState = {
    projectUrl: 'https://cloud.test/acme/notes',
    folder: '/Users/me/Notes',
    phase: 'repairing',
    pauseReason: null,
    progress: { done: 3, total: 4 },
    pending: 2,
    stuck: [
      {
        incidentId: 'incident-1',
        documentPath: 'memes/meme-019',
        relPath: 'memes/meme-019.md',
        reason: 'internal',
        owner: 'system',
        shape: null,
        detail: 'Timed out after 10000ms.',
        attempts: 3,
        since: 1000,
        nextRetryAt: null,
        recovery: {
          lifecycle: 'exhausted',
          stage: 'ordinary',
          stop: 'attempts',
          identityUncertain: false,
          maxAttempts: 3,
          deadlineAt: 9000,
        },
      },
    ],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 2000,
  };
  const listed = { projectUrl: state.projectUrl, folder: state.folder };

  expect(
    readFolderListing([
      { ...listed, state },
      {
        ...listed,
        state: {
          ...state,
          stuck: [
            ...state.stuck,
            { relPath: 'broken.md' },
            {
              ...state.stuck[0],
              relPath: 'newer.md',
              reason: 'a-reason-from-a-newer-host',
              recovery: {
                ...state.stuck[0]?.recovery,
                localCopy: 'absent',
                unsentLocalChange: 'a-change-from-a-newer-host',
              },
            },
          ],
        },
      },
      { ...listed, state: { phase: 'repairing' } },
      { ...listed, state: null },
      {
        ...listed,
        state: {
          ...state,
          phase: 'paused',
          pauseReason: 'sync-state-damaged',
          syncStateBackup: '/home/backups/one',
          stuck: [],
        },
      },
    ]),
  ).toEqual([
    {
      ...listed,
      syncState: {
        readable: true,
        phase: 'repairing',
        pending: 2,
        stuck: [
          {
            relPath: 'memes/meme-019.md',
            reason: 'internal',
            detail: 'Timed out after 10000ms.',
            owner: 'system',
            recovery: { lifecycle: 'exhausted' },
          },
        ],
        unreadableStuck: 0,
      },
    },
    {
      ...listed,
      syncState: expect.objectContaining({
        readable: true,
        stuck: [
          expect.objectContaining({ relPath: 'memes/meme-019.md', reason: 'internal' }),
          {
            relPath: 'newer.md',
            reason: null,
            detail: 'Timed out after 10000ms.',
            owner: 'system',
            recovery: { lifecycle: 'exhausted', localCopy: 'absent' },
          },
        ],
        unreadableStuck: 1,
      }),
    },
    { ...listed, syncState: { readable: false } },
    listed,
    {
      ...listed,
      syncState: {
        readable: true,
        phase: 'paused',
        pending: 2,
        stuck: [],
        unreadableStuck: 0,
        recordsProblem: { kind: 'sync-state-damaged', backup: '/home/backups/one' },
      },
    },
  ]);
});

test('official folder sync starts a fresh host after a crash leaves malformed discovery', async () => {
  const hostHome = createHostHome();
  onTestFinished(hostHome.remove);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { home, paths } = hostHome;
  ensurePrivateRunDir(paths);
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const client = createGatewayClient({
    paths,
    productName: brainCliProduct().productName,
    client: 'cli',
    version: 'test',
    launch: () => {
      const host = startHostProcess(hostHome, ['--port', '0']);
      onTestFinished(async () => {
        host.sigkill();
        await host.exited;
      });
      return undefined;
    },
  });
  const start = vi.fn(client.start);
  const control = await loadFolderSyncControl(home, 'test', start, {});
  expect(await control.folders()).toEqual([]);
  expect(start).toHaveBeenCalledTimes(1);
});

test('a folder sync command whose start still finds the old process there after its own wait is refused as stopping, in the start’s own words', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  try {
    const cause = 'The start gave up waiting for the old process to go.';
    const control = await loadFolderSyncControl(home, 'test', async () => ({
      kind: 'failed',
      code: 'still-ending',
      cause,
    }));
    expect(await control.call('retiredFolders', [])).toEqual({
      unavailable: 'stopping',
      message: cause,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a folder sync command that meets an earlier background process is refused as too old, whether it found that process or its start did', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  try {
    const cause = 'The background process is older than this CLI, so nothing ran.';
    const metByStart = await loadFolderSyncControl(home, 'test', async () => ({
      kind: 'failed',
      code: 'older',
      cause,
    }));
    expect(await metByStart.call('retiredFolders', [])).toEqual({
      unavailable: 'too-old',
      message: cause,
    });
    owner.answers.push({
      kind: 'unverified',
      pid: process.pid,
      cause: 'It is older than this build.',
      category: 'unsupported-control-protocol',
      olderProtocol: true,
    });
    const found = await loadFolderSyncControl(home, 'test', async () => {
      throw new Error('nothing starts while an earlier background process runs');
    });
    expect(await found.call('retiredFolders', [])).toEqual({
      unavailable: 'too-old',
      message: expect.stringContaining(`(pid ${process.pid}) is older than this CLI`),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an ending process whose control socket closes during the inventory reads is reported as stopping', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  try {
    const closed = new ControlError('failed', 'Control socket closed.');
    owner.answers = [
      { kind: 'stopping', pid: 4242 },
      drainingOwner(4242, closed),
      { kind: 'stopping', pid: 4242 },
    ];
    const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
    expect(await control.inventory()).toEqual({
      stopping: 'The OpenKnowledge background process (pid 4242) is stopping.',
      pid: 4242,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an ending process that still answers after a failed inventory read surfaces the failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
  try {
    const timedOut = new ControlError('failed', 'The menu view took too long.');
    owner.answers = [
      { kind: 'stopping', pid: 4242 },
      drainingOwner(4242, timedOut),
      drainingOwner(4242, timedOut),
    ];
    const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
    await expect(control.inventory()).rejects.toBe(timedOut);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('rotate-token refuses a background process whose start the Windows reader cannot read, and says how to restore the reader', async () => {
  onWindowsWithStartReader(addonMissing);
  const pid = liveStandInProcess();
  const home = hostHomeListingAnotherControlSocket(pid);
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  const refused = await control.rotateToken();
  expect(refused).toMatchObject({
    pid,
    unverified: expect.stringContaining(`Could not read when process ${pid} started`),
  });
  expect(refused).toMatchObject({ unverified: expect.stringContaining(RESTORE_THE_READER) });
});

test('rotate-token refuses a background process whose start the Windows query is refused for, and says reinstalling will not help', async () => {
  onWindowsWithStartReader(addonRefusingTheQuery);
  const pid = liveStandInProcess();
  const home = hostHomeListingAnotherControlSocket(pid);
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  const refused = await control.rotateToken();
  expect(refused).toMatchObject({
    pid,
    unverified: expect.stringContaining(`Could not read when process ${pid} started`),
  });
  expect(refused).toMatchObject({ unverified: expect.stringContaining(RETRY_FROM_AN_ACCOUNT) });
  expect(refused).not.toMatchObject({ unverified: expect.stringContaining(RESTORE_THE_READER) });
});

test('rotate-token refuses a background process whose start reads normally on Windows without a start-read cause', async () => {
  onWindowsWithStartReader(addonReadingAStartBeforeTheRecord);
  const pid = liveStandInProcess();
  const home = hostHomeListingAnotherControlSocket(pid);
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  const refused = await control.rotateToken();
  expect(refused).toMatchObject({ pid, unverified: expect.stringContaining(OTHER_CONTROL_SOCKET) });
  expect(refused).not.toMatchObject({
    unverified: expect.stringContaining('Could not read when process'),
  });
});

test('ps after the inventory still names the unreadable Windows start and how to restore the reader, in its text and its JSON', async () => {
  onWindowsWithStartReader(addonMissing);
  const pid = liveStandInProcess();
  const home = hostHomeListingAnotherControlSocket(pid);
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  expect(await control.inventory()).toMatchObject({
    pid,
    unverified: expect.stringContaining(RESTORE_THE_READER),
  });
  const nativeLoadsBeforePs = vi.mocked(requireNativeConfigModule).mock.calls.length;
  const listed = await control.ps();
  expect(vi.mocked(requireNativeConfigModule).mock.calls.length).toBe(nativeLoadsBeforePs);
  if (listed === 'too-new') throw new Error('ps reported a newer background process');
  expect(listed.text).toContain(`Could not read when process ${pid} started`);
  expect(listed.text).toContain(RESTORE_THE_READER);
  expect(listed.json).toMatchObject({
    unverified: {
      pid,
      cause: OTHER_CONTROL_SOCKET,
      startRead: expect.stringContaining(RESTORE_THE_READER),
    },
  });
});

test('ps lists a background process whose start reads normally on Windows without a start-read explanation', async () => {
  onWindowsWithStartReader(addonReadingAStartBeforeTheRecord);
  const pid = liveStandInProcess();
  const home = hostHomeListingAnotherControlSocket(pid);
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  await control.inventory();
  const listed = await control.ps();
  if (listed === 'too-new') throw new Error('ps reported a newer background process');
  expect(listed.text).toContain(OTHER_CONTROL_SOCKET);
  expect(listed.text).not.toContain('Could not read when process');
  expect(listed.json).toMatchObject({ unverified: { pid, cause: OTHER_CONTROL_SOCKET } });
  expect(listed.json).not.toHaveProperty('unverified.startRead');
});

test('ps and the leftover check offer no cleanup for a brain server stop all leaves to its background process, or for that process, when its discovery record is missing', async () => {
  const { home, hostPid, servingPid, startingPid } =
    hostHomeRecordingABrainItsBackgroundProcessRuns();
  const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
  const verbose = await control.ps();
  if (verbose === 'too-new') throw new Error('ps reported a newer background process');
  const plain = await control.leftovers();
  if ('undetermined' in plain) throw new Error(plain.undetermined);
  const supervised = `its background process (pid ${hostPid}) still runs it, so it was not signalled`;
  for (const found of [verbose.leftovers.leftovers, plain.found]) {
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pid: hostPid, kind: 'gateway-host' }),
        expect.objectContaining({ pid: servingPid, kind: 'project-server' }),
        expect.objectContaining({ pid: startingPid, kind: 'project-server' }),
      ]),
    );
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pid: hostPid, endManually: false }),
        expect.objectContaining({ pid: servingPid, reason: supervised, endManually: false }),
        expect.objectContaining({ pid: startingPid, reason: supervised, endManually: false }),
      ]),
    );
  }
  const ours = new RegExp(`(?:^|\\D)(?:${[hostPid, servingPid, startingPid].join('|')})(?:\\D|$)`);
  for (const text of [verbose.text, plain.text]) {
    expect(text).toContain(supervised);
    expect(text).not.toContain('stop all` ends');
  }
  expect(plain.text).not.toContain('Check each one');
  const runLines = verbose.text.split('\n').filter((line) => line.includes('then run:'));
  for (const line of runLines) expect(line.slice(line.indexOf('then run:'))).not.toMatch(ours);
  expect(verbose.json).not.toMatchObject({ killCommand: expect.stringMatching(ours) });
});

test.for([
  { registry: 'registered', hostRegistered: true },
  { registry: 'unregistered', hostRegistered: false },
])(
  'ps and the leftover check offer no cleanup for a brain server a reporting background process runs but did not list, when that process is $registry',
  async ({ hostRegistered }) => {
    const { home, hostPid, servingPid, startingPid } =
      hostHomeRecordingABrainItsBackgroundProcessRuns(hostRegistered);
    owner.answers = [ownerReportingOnlyItself(hostPid), ownerReportingOnlyItself(hostPid)];
    const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
    const verbose = await control.ps();
    if (verbose === 'too-new') throw new Error('ps reported a newer background process');
    const plain = await control.leftovers();
    if ('undetermined' in plain) throw new Error(plain.undetermined);
    expect(owner.answers).toEqual([]);
    const supervised = `its background process (pid ${hostPid}) still runs it, so it was not signalled`;
    for (const found of [verbose.leftovers.leftovers, plain.found]) {
      expect(found.map((entry) => entry.pid).sort()).toEqual([servingPid, startingPid].sort());
      expect(found).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pid: servingPid, reason: supervised, endManually: false }),
          expect.objectContaining({ pid: startingPid, reason: supervised, endManually: false }),
        ]),
      );
    }
    const ours = new RegExp(
      `(?:^|\\D)(?:${[hostPid, servingPid, startingPid].join('|')})(?:\\D|$)`,
    );
    for (const text of [verbose.text, plain.text]) {
      expect(text).toContain(supervised);
      expect(text).not.toContain('stop all` ends');
    }
    expect(plain.text).not.toContain('Check each one');
    const runLines = verbose.text.split('\n').filter((line) => line.includes('then run:'));
    for (const line of runLines) expect(line.slice(line.indexOf('then run:'))).not.toMatch(ours);
    expect(verbose.json).not.toMatchObject({ killCommand: expect.stringMatching(ours) });
  },
);

test.for([{ alongside: 'nothing' }, { alongside: 'a folder sync it runs' }])(
  'ps and the leftover check do not advise running stop all again for a background process it cannot stop, with $alongside',
  async ({ alongside }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-host-control-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const paths = backgroundHostPaths(brainCliProduct(), home);
    ensurePrivateRunDir(paths);
    const hostPid = liveStandInProcess();
    const startedAt = new Date().toISOString();
    registerHostProcess(paths, {
      pid: hostPid,
      kind: 'gateway-host',
      hostPid,
      osStartedAt: readRegisteredProcessStart(hostPid),
      startedAt,
    });
    const syncPid = alongside === 'nothing' ? null : liveStandInProcess();
    if (syncPid !== null)
      registerHostProcess(paths, {
        pid: syncPid,
        kind: 'folder-sync',
        hostPid,
        osStartedAt: readRegisteredProcessStart(syncPid),
        startedAt,
      });
    const control = await loadHostControl(home, 'test', async () => ({ kind: 'started' }) as never);
    const verbose = await control.ps();
    if (verbose === 'too-new') throw new Error('ps reported a newer background process');
    const plain = await control.leftovers();
    if ('undetermined' in plain) throw new Error(plain.undetermined);
    for (const found of [verbose.leftovers.leftovers, plain.found])
      expect(found.map((entry) => [entry.pid, entry.kind, entry.endManually])).toEqual(
        expect.arrayContaining([
          [hostPid, 'gateway-host', false],
          ...(syncPid === null ? [] : [[syncPid, 'folder-sync', false]]),
        ]),
      );
    for (const text of [verbose.text, plain.text]) {
      expect(text).toMatch(
        new RegExp(
          `${hostPid}\\D[^\\n]*it is a background process, so it is not offered for cleanup`,
        ),
      );
      expect(text).not.toContain(stopAgainLater());
    }
  },
);
