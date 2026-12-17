import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  BRAIN_SERVER_FOLDER_GONE_EXIT_CODE,
  brainLocatorFileName,
  DESKTOP_PRODUCTS,
  LOCAL_IMPORT_PROGRESS_STALE_MS,
} from '@inkeep/openknowledge-core';
import {
  importProgressPath,
  localBrainDirectory,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  backgroundHostPaths,
  brainSpawnErrorLogPath,
  LOCATOR_VERSION_CEILING,
  localStartProblem,
  readRegisteredProcesses,
  registerHostProcess,
  STOP_RETIRE_WAIT_MS,
} from '@inkeep/openknowledge-core/server';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import {
  conversionRecordPath,
  type ImportedLocalBrain,
  markBrainConverted,
  markBrainConverting,
  NewerBrainLocatorError,
} from '@inkeep/openknowledge-local-brain';
import {
  acquireServerAuthority,
  acquireServerLock,
  assessLockHolder,
  getMachineId,
  PROTOCOL_VERSION,
  RETIRE_SECRET_FILE,
  RUNTIME_VERSION,
  readServerLock,
  releaseServerLock,
  resolveLockDir,
  sendServerDiagnostics,
  shutdownReceiptPath,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectBrainDiagnostics } from '../../../tests/support/brain-diagnostics.test-helper.ts';
import { heldBrainChecks } from '../../brain-checks/brain-checks.test-helper.ts';
import { initFolderInChild } from '../../commands/init-folder.test-helper.ts';
import { BRAIN_KEEPALIVE_TTL_MS } from '../../constants.ts';
import { createLocalBrains, type LocalBrains } from '../../mcp/brain/local-brains.ts';
import { createHostProcessRegistry } from '../registry/host-registry.ts';
import { startAnsweringHolder } from '../testing/answering-holder.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../testing/local-folder-brain.test-helper.ts';
import { createHolderStop } from './brain-server-operation.ts';
import { CHILD_CRASH_LIMIT } from './child-serving-state.ts';
import { createLocalBrainDeletion } from './local-brain-deletion.ts';
import {
  type BrainSupervisor,
  ChildCrashLoopError,
  createBrainSupervisor,
  OtherChannelHolderError,
  startWaitOverrides,
} from './supervisor.ts';

const CLI_ENTRY = resolve(import.meta.dirname, '../../../dist/cli.mjs');
const CLI_ENTRY_URL = pathToFileURL(CLI_ENTRY).href;

let home: string;
let supervisors: BrainSupervisor[];
let closers: (() => Promise<void>)[];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-supervisor-')));
  mkdirSync(join(home, '.openknowledge'), { recursive: true });
  writeFileSync(join(home, '.openknowledge', 'machine-id'), getMachineId());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  if (process.platform !== 'win32') vi.stubEnv('SHELL', '/bin/sh');
  supervisors = [];
  closers = [];
});

afterEach(() => vi.unstubAllEnvs());

afterEach(async () => {
  for (const supervisor of supervisors) await supervisor.stopAll();
  for (const close of closers) await close().catch(() => undefined);
  rmSync(home, { recursive: true, force: true });
});

type FolderBrain = ImportedLocalBrain & {
  readonly projectRoot: string;
  readonly lockDir: string;
};

async function folderBrain(alias: string): Promise<FolderBrain> {
  const brain = await createLocalFolderBrain(alias, {
    stateRoot: join(home, '.openknowledge'),
    channel: 'stable',
    home,
  });
  if (!brain.projectRoot || !brain.lockDir) {
    throw new Error(`Expected folder brain ${alias} to have projectRoot and lockDir`);
  }
  return { ...brain, projectRoot: brain.projectRoot, lockDir: brain.lockDir };
}

function folderTarget(brain: FolderBrain) {
  return {
    kind: 'folder' as const,
    brainRoot: brain.projectRoot,
    lockDir: brain.lockDir,
    alias: brain.alias,
    brainId: brain.projectId,
  };
}

async function startExternalHost(
  brain: FolderBrain,
  options: Parameters<typeof startFolderBrainHost>[1] = {},
) {
  const previousChannel = process.env.OPENKNOWLEDGE_CHANNEL;
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.OPENKNOWLEDGE_CHANNEL = 'stable';
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const started = await startFolderBrainHost(brain, {
      stateRoot: join(home, '.openknowledge'),
      authorityRegistryPath: join(home, 'server-authority.sqlite'),
      ...options,
    });
    const close = async () => {
      try {
        await started.close();
      } finally {
        releaseServerLock(brain.lockDir);
      }
    };
    closers.push(close);
    return { ...started, close };
  } finally {
    if (previousChannel === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
    else process.env.OPENKNOWLEDGE_CHANNEL = previousChannel;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
}

function acquireLockForChild(
  lockDir: string,
  brainRoot: string,
  url: string | null,
  pid: number,
  brainId?: string,
) {
  const path = acquireServerLock(lockDir, {
    port: url === null ? 0 : Number(new URL(url).port),
    ...(url === null ? {} : { url }),
    worktreeRoot: brainRoot,
    ...(brainId === undefined ? {} : { brainId }),
  });
  const lock = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...lock, pid, processStart: undefined }));
  expect(readServerLock(lockDir)?.pid).toBe(pid);
}

function supervisor(overrides: Partial<Parameters<typeof createBrainSupervisor>[0]> = {}) {
  const spawned: string[][] = [];
  const children: ChildProcess[] = [];
  const created = createBrainSupervisor({
    cliEntry: CLI_ENTRY,
    channel: 'stable',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    execPath: process.execPath,
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
    readyTimeoutMs: 30_000,
    home,
    authorityRegistryPath: join(home, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, args, options) => {
      spawned.push([...args]);
      const child = spawn(file, [...args], options);
      children.push(child);
      return child;
    },
    ...overrides,
  });
  supervisors.push(created);
  return { supervisor: created, spawned, children };
}

describe('brain child supervisor', () => {
  test('a folder brain starts once as a child that serves its API, even when asked twice at once', async () => {
    const brain = await folderBrain('notes');
    writeFileSync(
      join(brain.projectRoot, '.openknowledge/config.yml'),
      'validation:\n  links: 42\n',
    );
    const events: string[] = [];
    const {
      supervisor: host,
      spawned,
      children,
    } = supervisor({ log: (line) => events.push(line) });
    const [first, second] = await Promise.all([host.startFolder(brain), host.startFolder(brain)]);
    expect(second).toBe(first);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual(expect.arrayContaining(['start']));
    expect(spawned[0]).not.toContain('--sqlite');
    expect((await fetch(`${first}/v1/brains/local/bootstrap`)).status).toBe(200);
    expect(host.status()).toEqual([
      expect.objectContaining({ alias: 'notes', serving: 'running', owner: 'spawned', url: first }),
    ]);
    expect(readServerLock(brain.lockDir)).toMatchObject({
      url: first,
      worktreeRoot: brain.projectRoot,
    });
    expect(readFileSync(brainSpawnErrorLogPath(brain.projectRoot, home), 'utf8')).toContain(
      `${join(brain.projectRoot, '.openknowledge/config.yml')}: the value of validation.links can't be used`,
    );
    await expectBrainDiagnostics(brain.projectRoot, home);
    const serverExits = children.map((child) => once(child, 'exit'));
    const renamed = join(home, 'renamed-notes');
    renameSync(brain.projectRoot, renamed);
    await Promise.all(serverExits);
    expect(
      events,
      JSON.stringify(children.map((child) => [child.exitCode, child.signalCode])),
    ).toContain('notes stopped because its folder is gone');
    expect(readFileSync(join(renamed, 'note.md'), 'utf8')).toBe('# notes\n');
  }, 60_000);

  test("on Windows a folder brain's server is launched outside its folder and names the folder it serves", async () => {
    const brain = await folderBrain('notes');
    const platform = process.platform;
    const restorePlatform = () =>
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    onTestFinished(restorePlatform);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const launches: { args: readonly string[]; cwd: string }[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        restorePlatform();
        launches.push({ args: [...args], cwd: String(options.cwd) });
        return spawn(file, ['-e', 'process.exit(1)'], { ...options, cwd: home });
      },
    });

    await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);

    expect(launches).toHaveLength(1);
    for (const launch of launches) {
      expect(launch.args).toContain(`--served-folder=${brain.projectRoot}`);
      const fromBrain = relative(brain.projectRoot, launch.cwd);
      expect(
        fromBrain === '' || (!fromBrain.startsWith('..') && !isAbsolute(fromBrain)),
        launch.cwd,
      ).toBe(false);
    }
  });

  test('a spawned brain server host logs the ready wait and pid', async () => {
    const brain = await folderBrain('notes');
    const logged: string[] = [];
    const { supervisor: host } = supervisor({ log: (message) => logged.push(message) });
    const started = Date.now();
    await host.startFolder(brain);
    const waited = Date.now() - started;
    const pid = readServerLock(brain.lockDir)?.pid;
    const ready = logged
      .map((line) => /^notes ready (\d+) ms after spawn \(pid (\d+)\)$/.exec(line))
      .filter((match) => match !== null);
    expect(ready).toHaveLength(1);
    expect(Number(ready[0]?.[2])).toBe(pid);
    expect(Number(ready[0]?.[1])).toBeGreaterThan(0);
    expect(Number(ready[0]?.[1])).toBeLessThanOrEqual(waited);
  }, 60_000);

  test('a spawned brain server is registered with its folder and unregistered once it exits', async () => {
    const brain = await folderBrain('notes');
    const added: { pid: number; kind: string; project: unknown }[] = [];
    const removed: number[] = [];
    const { supervisor: host } = supervisor({
      registry: {
        add: (pid, kind, registered) => added.push({ pid, kind, project: registered }),
        remove: (pid) => removed.push(pid),
        adopt: () => 'settled',
      },
    });
    await host.startFolder(brain);
    expect(added).toEqual([
      {
        pid: expect.any(Number),
        kind: 'project-server',
        project: { alias: 'notes', root: brain.projectRoot, lockDir: brain.lockDir },
      },
    ]);
    expect(removed).toEqual([]);
    await host.stop(brain.projectId);
    await expect.poll(() => removed, { timeout: 10_000 }).toEqual([added[0]?.pid]);
  }, 60_000);

  test('stopping goes through the retire endpoint and leaves no lock behind', async () => {
    const brain = await folderBrain('notes');
    const { supervisor: host } = supervisor();
    await host.startFolder(brain);
    expect(await host.stop(brain.projectId)).toMatchObject({ kind: 'retired' });
    expect(readServerLock(brain.lockDir)).toBeNull();
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
  }, 60_000);

  test('a start that names no brain is not stopped by the ID of the brain last served from its folder', async () => {
    const brain = await folderBrain('notes');
    let holdStarts = false;
    const held: ChildProcess[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        if (!holdStarts) return spawn(file, [...args], options);
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        held.push(child);
        return child;
      },
    });
    try {
      await host.startFolder(brain);
      expect(await host.stop(brain.projectId)).toMatchObject({ kind: 'retired' });
      holdStarts = true;
      const unnamed = {
        kind: 'folder',
        brainRoot: brain.projectRoot,
        lockDir: brain.lockDir,
        alias: brain.alias,
      } as const;
      void host.startBrain({ target: unnamed }, new AbortController().signal);
      await expect.poll(() => host.status()[0]?.serving).toBe('starting');
      expect(host.status()[0]?.projectId).toBeUndefined();
      expect(await host.stop(brain.projectId)).toEqual({ kind: 'not-running' });
      expect(host.status()[0]?.serving).toBe('starting');
    } finally {
      for (const child of held) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  }, 60_000);

  test('a server that refuses the retire request is ended by signal and reported as signalled', async () => {
    const brain = await folderBrain('notes');
    const { supervisor: host } = supervisor();
    await host.startFolder(brain);
    rmSync(join(brain.lockDir, RETIRE_SECRET_FILE), { force: true });
    expect(await host.stop(brain.projectId)).toMatchObject({
      kind: 'refused',
      signalled: true,
    });
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
  }, 60_000);

  test('a cooperative stop is not reported as signalled', async () => {
    const brain = await folderBrain('notes');
    const { supervisor: host } = supervisor();
    await host.startFolder(brain);
    expect((await host.stop(brain.projectId)).signalled).toBeUndefined();
  }, 60_000);

  test('a clean retire of the owned child waits for its delayed exit without calling it forced', async () => {
    const brain = await folderBrain('notes');
    const receiptPath = join(brain.lockDir, 'shutdown-receipt.json');
    let child: ChildProcess | undefined;
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const script = `
          import { existsSync } from 'node:fs';
          const hold = setInterval(() => {}, 1000);
          const watcher = setInterval(() => {
            if (!existsSync(${JSON.stringify(receiptPath)})) return;
            clearInterval(watcher);
            setTimeout(() => clearInterval(hold), 3000);
          }, 10);
          process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
          await import(${JSON.stringify(CLI_ENTRY_URL)});
        `;
        child = spawn(file, ['--input-type=module', '-e', script], options);
        return child;
      },
    });
    try {
      await host.startFolder(brain);
      const outcome = await host.stop(brain.projectId);
      expect(outcome).toMatchObject({ kind: 'retired' });
      expect(outcome.signalled).toBeUndefined();
      expect(child?.exitCode).toBe(0);
      expect(readServerLock(brain.lockDir)).toBeNull();
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  }, 60_000);

  test('a retired owned child that never exits is still ended within the stop grace', async () => {
    const brain = await folderBrain('notes');
    let child: ChildProcess | undefined;
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const script = `
          let exited = false;
          process.exit = (code = 0) => {
            if (!exited) {
              exited = true;
              process.emit('exit', code);
            }
          };
          setInterval(() => {}, 1000);
          process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
          await import(${JSON.stringify(CLI_ENTRY_URL)});
        `;
        child = spawn(file, ['--input-type=module', '-e', script], options);
        return child;
      },
    });
    try {
      await host.startFolder(brain);
      const outcome = await host.stop(brain.projectId);
      expect(outcome).toMatchObject({ kind: 'retired', signalled: true });
      expect(child !== undefined && (child.exitCode !== null || child.signalCode !== null)).toBe(
        true,
      );
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  }, 60_000);

  test('each waiter on a folder start is answered for the brain it expected', async () => {
    const folder = join(home, 'notes');
    const lockDir = resolveLockDir(folder);
    mkdirSync(lockDir, { recursive: true });
    const actual = randomUUID();
    const expected = randomUUID();
    const target = { kind: 'folder', brainRoot: folder, lockDir, alias: 'notes' } as const;
    const holder = await startAnsweringHolder();
    const { supervisor: host, spawned } = supervisor();
    try {
      acquireLockForChild(lockDir, folder, holder.url, holder.pid, actual);
      const message = `The folder ${folder} changed while it was opening. Try opening it again.`;
      const [withExpectation, withoutExpectation, agent] = await Promise.allSettled([
        host.startBrain({ target: { ...target, brainId: expected } }, new AbortController().signal),
        host.startBrain({ target }, new AbortController().signal),
        host.startFolder({
          projectRoot: target.brainRoot,
          lockDir: target.lockDir,
          alias: target.alias,
          kind: 'imported',
          scope: 'this-device',
          projectId: expected,
          directory: join(home, 'brains', expected),
          databasePath: join(home, 'brains', expected, 'project.sqlite'),
          contentRoot: folder,
        }),
      ]);
      expect(withExpectation).toEqual({
        status: 'fulfilled',
        value: { kind: 'failed', failure: { kind: 'project-open-refused', message } },
      });
      expect(withoutExpectation).toMatchObject({
        status: 'fulfilled',
        value: { kind: 'ready', projectId: actual, server: { pid: holder.pid } },
      });
      expect(agent).toMatchObject({
        status: 'rejected',
        reason: {
          message:
            '`notes` could not be started: its folder changed while it was opening; try opening it again',
        },
      });
      expect(host.status()).toMatchObject([{ projectId: actual, serving: 'running' }]);
      expect(await host.startBrain({ target: { ...target, brainId: actual } })).toMatchObject({
        kind: 'ready',
        projectId: actual,
        server: { pid: holder.pid },
      });
      expect(spawned).toEqual([]);
    } finally {
      host.close();
      releaseServerLock(lockDir);
      await holder.stop();
    }
  });

  test('a current server from this channel is adopted instead of starting another', async () => {
    const brain = await folderBrain('notes');
    const running = await startExternalHost(brain);
    const { supervisor: host, spawned } = supervisor();
    expect(await host.startFolder(brain)).toBe(running.url);
    expect(spawned).toEqual([]);
    expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
    expect(host.processes()).toEqual([
      expect.objectContaining({ pid: process.pid, kind: 'project-server', project: 'notes' }),
    ]);
  }, 60_000);

  async function adoptThroughRegistryFailure(
    fail: (record: string) => void,
    recover: (record: string) => void,
  ) {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    acquireLockForChild(brain.lockDir, brain.projectRoot, holder.url, holder.pid, brain.projectId);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const departedHost = 2 ** 22 + 1;
    registerHostProcess(paths, {
      pid: holder.pid,
      kind: 'project-server',
      project: 'notes',
      projectRoot: brain.projectRoot,
      lockDir: brain.lockDir,
      hostPid: departedHost,
      osStartedAt: null,
      startedAt: new Date().toISOString(),
    });
    const records = readdirSync(paths.runDir);
    expect(records).toHaveLength(1);
    const record = join(paths.runDir, records[0] ?? '');
    const logs: string[] = [];
    const { supervisor: host } = supervisor({
      registry: createHostProcessRegistry(paths, (message) => logs.push(message)),
    });
    try {
      fail(record);
      try {
        expect(await host.startFolder(brain)).toBe(holder.url);
      } finally {
        recover(record);
      }
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      expect(readRegisteredProcesses(paths)).toEqual([
        expect.objectContaining({ pid: holder.pid, hostPid: departedHost }),
      ]);
      expect(await host.startFolder(brain)).toBe(holder.url);
      expect(readRegisteredProcesses(paths)).toEqual([
        expect.objectContaining({
          pid: holder.pid,
          hostPid: process.pid,
          project: 'notes',
          projectRoot: brain.projectRoot,
          lockDir: brain.lockDir,
        }),
      ]);
      expect(logs).toContainEqual(
        expect.stringContaining(
          `process ${holder.pid} could not be recorded as run by this background process: `,
        ),
      );
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await holder.stop();
    }
  }

  test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
    'a registered server adopted while its record could not be read is recorded as run by this process once a later start reuses it',
    () =>
      adoptThroughRegistryFailure(
        (record) => chmodSync(record, 0o000),
        (record) => chmodSync(record, 0o600),
      ),
  );

  test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
    'a registered server adopted while its record could not be rewritten is recorded as run by this process once a later start reuses it',
    () =>
      adoptThroughRegistryFailure(
        (record) => chmodSync(dirname(record), 0o500),
        (record) => chmodSync(dirname(record), 0o700),
      ),
  );

  test('a server adopted with no registry record gains none, however often a start reuses it', async () => {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    acquireLockForChild(brain.lockDir, brain.projectRoot, holder.url, holder.pid, brain.projectId);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const unrelated = {
      pid: 2 ** 22 + 2,
      kind: 'project-server',
      hostPid: 2 ** 22 + 1,
      osStartedAt: null,
      startedAt: new Date().toISOString(),
    } as const;
    registerHostProcess(paths, unrelated);
    const { supervisor: host } = supervisor({
      registry: createHostProcessRegistry(paths, () => undefined),
    });
    try {
      expect(await host.startFolder(brain)).toBe(holder.url);
      expect(await host.startFolder(brain)).toBe(holder.url);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      expect(readRegisteredProcesses(paths)).toEqual([unrelated]);
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await holder.stop();
    }
  });

  test('a server it adopted that then exits on its own reads as stopped, not running', async () => {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    acquireLockForChild(brain.lockDir, brain.projectRoot, holder.url, holder.pid, brain.projectId);
    const logs: string[] = [];
    const released: string[] = [];
    const { supervisor: host, spawned } = supervisor({
      log: (message) => logs.push(message),
      onKeepaliveReleased: (brainId) => released.push(brainId),
    });
    try {
      expect(await host.startFolder(brain)).toBe(holder.url);
      expect(spawned).toEqual([]);
      expect(host.status()[0]).toMatchObject({ serving: 'running', owner: 'adopted' });
      await holder.stop();
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      expect(host.processes()).toEqual([]);
      expect(released).toEqual([brain.projectId]);
      expect(logs).toContain(
        `notes's server (pid ${holder.pid}), which this background process did not start, is no longer running`,
      );
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await holder.stop();
    }
  });

  test.each([
    ['ps', (host: BrainSupervisor) => void host.processes()],
    ["an agent's call", (host: BrainSupervisor, brainId: string) => host.touch(brainId)],
  ] as const)(
    '%s alone notices that an adopted server exited and releases its pin',
    async (_label, read) => {
      const brain = await folderBrain('notes');
      const holder = await startAnsweringHolder();
      acquireLockForChild(
        brain.lockDir,
        brain.projectRoot,
        holder.url,
        holder.pid,
        brain.projectId,
      );
      const released: string[] = [];
      const seen: string[] = [];
      const { supervisor: host } = supervisor({
        onKeepaliveReleased: (brainId) => released.push(brainId),
        onServingChange: () => seen.push('changed'),
      });
      try {
        expect(await host.startFolder(brain)).toBe(holder.url);
        seen.length = 0;
        await holder.stop();
        read(host, brain.projectId);
        expect(released).toEqual([brain.projectId]);
        expect(seen).toEqual(['changed']);
        expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      } finally {
        host.close();
        releaseServerLock(brain.lockDir);
        await holder.stop();
      }
    },
  );

  test('an adopted server whose lock cannot be read is judged by its own process', async () => {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    acquireLockForChild(brain.lockDir, brain.projectRoot, holder.url, holder.pid, brain.projectId);
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      onKeepaliveReleased: (brainId) => released.push(brainId),
    });
    try {
      expect(await host.startFolder(brain)).toBe(holder.url);
      writeFileSync(join(brain.lockDir, 'server.lock'), '{ not json');
      expect(host.processes()).toEqual([
        expect.objectContaining({ pid: holder.pid, kind: 'project-server' }),
      ]);
      expect(host.status()[0]).toMatchObject({ serving: 'running', owner: 'adopted' });
      expect(released).toEqual([]);
      await holder.stop();
      expect(host.processes()).toEqual([]);
      expect(released).toEqual([brain.projectId]);
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await holder.stop();
    }
  });

  test('a stop that lands while a start probes the server that took over its lock never retires that server', async () => {
    const brain = await folderBrain('notes');
    const slowHolder = spawn(
      process.execPath,
      [
        '-e',
        `
          const { createServer } = require('node:http');
          const { createHash } = require('node:crypto');
          const server = createServer((request, response) => response.writeHead(404).end());
          let released = false;
          const held = [];
          process.stdin.once('data', () => {
            released = true;
            for (const answer of held.splice(0)) answer();
          });
          server.on('upgrade', (request, socket) => {
            process.stdout.write('probe\\n');
            const accept = createHash('sha1')
              .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
              .digest('base64');
            const answer = () => socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
            if (released) answer();
            else held.push(answer);
          });
          server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));
        `,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const { promise: probing, resolve: probed } = Promise.withResolvers<void>();
    const holderPort = await new Promise<string>((done) => {
      let text = '';
      slowHolder.stdout?.on('data', (chunk) => {
        text += String(chunk);
        const lines = text.split('\n');
        if (lines.length > 1) done(lines[0] ?? '');
        if (lines.includes('probe')) probed();
      });
    });
    const holderUrl = `http://127.0.0.1:${holderPort}`;
    const holderPid = slowHolder.pid;
    if (holderPid === undefined) throw new Error('the holder process has no pid');
    const exitedChild = Object.assign(new EventEmitter(), {
      pid: 2_000_000_000,
      exitCode: null as number | null,
      signalCode: null,
      unref: () => undefined,
      kill: () => true,
    }) as unknown as ChildProcess;
    let retireRequests = 0;
    const { supervisor: host } = supervisor({
      spawn: () => {
        acquireLockForChild(brain.lockDir, brain.projectRoot, holderUrl, holderPid);
        writeFileSync(join(brain.lockDir, RETIRE_SECRET_FILE), 'holder-secret\n');
        setImmediate(() => {
          Object.assign(exitedChild, { exitCode: 1 });
          exitedChild.emit('exit', 1, null);
        });
        return exitedChild;
      },
      fetch: (input, init) => {
        if (String(input).endsWith('/v1/local/server/retire')) retireRequests++;
        return fetch(input, init);
      },
    });
    try {
      const starting = host.startFolder(brain).catch((error: unknown) => error);
      await probing;
      const stopping = host.stop(brain.projectId);
      slowHolder.stdin?.write('answer\n');
      const stopped = await stopping;
      await starting;
      expect(stopped.kind).toBe('not-running');
      expect(retireRequests).toBe(0);
      expect(readServerLock(brain.lockDir)?.pid).toBe(holderPid);
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      const exited = once(slowHolder, 'exit');
      slowHolder.kill('SIGTERM');
      await exited;
    }
  });

  test('an older server that can be retired is retired, then replaced by a child', async () => {
    const brain = await folderBrain('notes');
    let older: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    older = await startExternalHost(brain, {
      onRetireRequested: () => void older?.close(),
    });
    const { supervisor: host, spawned } = supervisor({ runtimeVersion: '999.0.0' });
    await host.startFolder(brain);
    expect(spawned).toHaveLength(1);
    expect(readServerLock(brain.lockDir)?.pid).not.toBe(process.pid);
  }, 60_000);

  test.each([
    ['refuses the connection', 'refuse', 'error'],
    ['accepts the connection and never upgrades it', 'silent', 'timeout'],
  ] as const)(
    'a lock holder that %s is logged with each probe outcome and its identity verdict',
    async (_label, mode, outcome) => {
      const brain = await folderBrain('notes');
      const holder = spawn(
        process.execPath,
        [
          '-e',
          `
            const server = require('node:net').createServer((socket) => {
              if (process.argv[1] === 'refuse') socket.resetAndDestroy();
            });
            server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));
          `,
          mode,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const holderExited = once(holder, 'exit');
      closers.push(async () => {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
        await holderExited;
      });
      const holderPort = await new Promise<string>((done, fail) => {
        let text = '';
        let stderr = '';
        const deadline = setTimeout(
          () => fail(new Error('the holder did not print its port in 10 s')),
          10_000,
        );
        holder.stderr?.on('data', (chunk) => {
          stderr += String(chunk);
        });
        holder.once('error', (error) => {
          clearTimeout(deadline);
          fail(error);
        });
        holder.once('close', (code, signal) => {
          clearTimeout(deadline);
          fail(
            new Error(`the holder exited before printing its port (${code ?? signal}): ${stderr}`),
          );
        });
        holder.stdout?.on('data', (chunk) => {
          text += String(chunk);
          if (!text.includes('\n')) return;
          clearTimeout(deadline);
          done(text.split('\n')[0] ?? '');
        });
      });
      const holderPid = holder.pid;
      if (holderPid === undefined) throw new Error('the holder process has no pid');
      const exitedChild = Object.assign(new EventEmitter(), {
        pid: 2_000_000_000,
        exitCode: null as number | null,
        signalCode: null,
        unref: () => undefined,
        kill: () => true,
      }) as unknown as ChildProcess;
      const logs: string[] = [];
      const { supervisor: host } = supervisor({
        log: (message) => logs.push(message),
        spawn: () => {
          acquireLockForChild(
            brain.lockDir,
            brain.projectRoot,
            `http://127.0.0.1:${holderPort}`,
            holderPid,
          );
          setImmediate(() => {
            Object.assign(exitedChild, { exitCode: 1 });
            exitedChild.emit('exit', 1, null);
          });
          return exitedChild;
        },
      });
      try {
        await expect(host.startFolder(brain)).rejects.toThrow('which did not answer');
        const lock = readServerLock(brain.lockDir);
        if (lock === null) throw new Error('the holder lock is gone');
        const assessed = assessLockHolder(lock, { useRecentProcessStart: true });
        const identity =
          assessed.verdict === 'unverified' ? `unverified (${assessed.cause})` : assessed.verdict;
        expect(logs.filter((line) => line.startsWith("notes's server lock is held"))).toEqual([
          `notes's server lock is held by pid ${holderPid}, which did not answer at http://127.0.0.1:${holderPort} (probes: ${outcome}, ${outcome}, ${outcome}; holder identity before probing: ${identity}; lock started ${lock.startedAt}; runtime ${lock.runtimeVersion ?? 'unrecorded'})`,
        ]);
      } finally {
        host.close();
        releaseServerLock(brain.lockDir);
      }
    },
    30_000,
  );

  test('an older adopted pin cannot expire a caller while replacement retirement is pending', async () => {
    const brain = await folderBrain('notes');
    await startExternalHost(brain, { onRetireRequested: () => undefined });
    writeFileSync(join(brain.lockDir, RETIRE_SECRET_FILE), 'invalid-test-secret\n');
    const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
    const cleared = new Set<Parameters<typeof clearTimeout>[0]>();
    const schedule = globalThis.setTimeout;
    const cancel = globalThis.clearTimeout;
    const scheduled = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, ms, ...args) => {
        const handle = schedule(callback, ms, ...args);
        if (ms === BRAIN_KEEPALIVE_TTL_MS) callbacks.set(handle, () => callback(...args));
        return handle;
      });
    const cancelled = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
      cleared.add(handle);
      cancel(handle);
    });
    let retireRequests = 0;
    const retireStatuses: number[] = [];
    const { promise: enteredRetire, resolve: enterRetire } = Promise.withResolvers<void>();
    const { promise: heldRetire, resolve: resumeRetire } = Promise.withResolvers<void>();
    let local: LocalBrains | undefined;
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      runtimeVersion: '999.0.0',
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith('/v1/local/server/retire')) {
          retireStatuses.push(response.status);
          if (++retireRequests === 2) {
            enterRetire();
            await heldRetire;
          }
        }
        return response;
      },
      onKeepaliveReleased: (brainId) => {
        released.push(brainId);
        local?.releaseBrain(brainId);
      },
    });
    let oldPinTimer: ReturnType<typeof setTimeout> | undefined;
    local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => host.startFolder(entry),
      onCall: (brainId) => {
        host.touch(brainId);
        oldPinTimer = [...callbacks.keys()].at(-1);
      },
      log: () => undefined,
    });
    const activeLocal = local;
    const [target] = await activeLocal.list();
    const call = () =>
      activeLocal.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: { name: 'test-agent', version: '1' },
        identity: { connectionId: 'retire-pipe' },
        signal: new AbortController().signal,
      });
    try {
      await host.startFolder(brain);
      expect(await call()).not.toHaveProperty('isError', true);
      expect(retireRequests).toBe(1);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      const replacing = host.startFolder(brain);
      await enteredRetire;
      if (!oldPinTimer) throw new Error('Missing old supervisor pin timer');
      expect(retireStatuses).toEqual([403, 403]);
      const expire = callbacks.get(oldPinTimer);
      if (!expire) throw new Error('Missing old supervisor pin expiry');
      if (!cleared.has(oldPinTimer)) expire();
      resumeRetire();
      await replacing;
      const result = await call();
      const content = result.content[0];
      const error =
        result.isError && content?.type === 'text' ? JSON.parse(content.text).error : undefined;
      expect(error?.message).not.toBe('The local brain connection has closed.');
      expect(result).not.toHaveProperty('isError', true);
      expect(released).toEqual([]);
      expect((await host.stop(brain.projectId)).kind).toBe('refused');
      expect(released).toEqual([brain.projectId]);
    } finally {
      resumeRetire();
      scheduled.mockRestore();
      cancelled.mockRestore();
      await activeLocal.close();
    }
  }, 45_000);

  test('touch waits through an adopted stop and rearms after an external restart', async () => {
    const brain = await folderBrain('notes');
    let running: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    running = await startExternalHost(brain, {
      onRetireRequested: () => void running?.close(),
    });
    const ttl: Array<() => void> = [];
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
      if (ms === BRAIN_KEEPALIVE_TTL_MS) ttl.push(() => callback(...args));
      return schedule(callback, ms, ...args);
    });
    const { promise: entered, resolve: enterRetire } = Promise.withResolvers<void>();
    const { promise: held, resolve: resumeRetire } = Promise.withResolvers<void>();
    let retireCalls = 0;
    const { supervisor: host } = supervisor({
      fetch: async (input, init) => {
        if (String(input).endsWith('/v1/local/server/retire')) {
          retireCalls++;
          enterRetire();
          await held;
        }
        return fetch(input, init);
      },
    });
    try {
      await host.startFolder(brain);
      host.touch(brain.projectId);
      expect(ttl).toHaveLength(1);
      const stopping = host.stop(brain.projectId);
      await entered;
      const joinedStop = host.stop(brain.projectId);
      await expect(host.startFolder(brain)).rejects.toThrow('it is stopping');
      host.touch(brain.projectId);
      expect(ttl).toHaveLength(1);
      resumeRetire();
      expect((await stopping).kind).toBe('retired');
      expect((await joinedStop).kind).toBe('retired');
      expect(retireCalls).toBe(1);
      host.touch(brain.projectId);
      expect(ttl).toHaveLength(1);
      const replacement = await startExternalHost(brain);
      expect(await host.startFolder(brain)).toBe(replacement.url);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      host.touch(brain.projectId);
      expect(ttl).toHaveLength(2);
    } finally {
      resumeRetire();
      timer.mockRestore();
    }
  }, 45_000);

  test('a server without a recorded channel cannot be adopted', async () => {
    const brain = await folderBrain('notes');
    const running = await startExternalHost(brain);
    const file = join(brain.lockDir, 'server.lock');
    const lock = JSON.parse(readFileSync(file, 'utf8'));
    expect(lock.channel).toBe('stable');
    delete lock.channel;
    writeFileSync(file, JSON.stringify(lock));
    const { supervisor: host, spawned } = supervisor({ channel: 'oss' });
    await expect(host.startFolder(brain)).rejects.toThrow(/channel/);
    expect(spawned).toEqual([]);
    expect((await fetch(`${running.url}/v1/brains/local/bootstrap`)).status).toBe(200);
  });

  test.for([undefined, 'beta'])(
    'a new brain server records the supervisor channel when the inherited channel is %s',
    async (inherited, { signal }) => {
      const brainRoot = join(home, 'notes');
      mkdirSync(brainRoot);
      writeFileSync(join(brainRoot, 'note.md'), '# Notes\n');
      const lockDir = resolveLockDir(brainRoot);
      const { supervisor: host } = supervisor({
        channel: 'cloud',
        env: { ...process.env, OPENKNOWLEDGE_CHANNEL: inherited },
      });
      const reply = await host.startBrain(
        { target: { kind: 'folder', brainRoot, lockDir, alias: 'notes' } },
        signal,
      );
      if (reply.kind !== 'ready') throw new Error(reply.failure.message);
      expect(reply.outcome).toBe('started');
      expect(readServerLock(lockDir)).toMatchObject({ pid: reply.server.pid, channel: 'cloud' });
      expect(await sendServerDiagnostics(lockDir, false, signal, 'cloud')).toBe('applied');
    },
    60_000,
  );

  test('a recording choice is delivered only to the channel serving the folder', async () => {
    const brain = await folderBrain('notes');
    await startExternalHost(brain, {
      startedByBackgroundProcess: true,
      onRetireRequested: () => {},
    });
    const signal = new AbortController().signal;
    expect(await sendServerDiagnostics(brain.lockDir, false, signal, 'stable')).toBe('applied');
    expect(await sendServerDiagnostics(brain.lockDir, true, signal, 'oss')).toBe('unavailable');
  });

  test('manual reopen requires the other installation to release its folder', async () => {
    const brain = await folderBrain('handoff');
    const registry = join(home, '.openknowledge-oss', 'background', 'folder-bindings.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(
      registry,
      JSON.stringify({
        bindings: [{ folder: brain.projectRoot, projectUrl: 'https://s.test/projects/wiki' }],
      }),
    );
    const { supervisor: host, spawned } = supervisor();
    await expect(host.startFolder(brain)).rejects.toThrow(/OpenKnowledge-OSS/);
    expect(spawned).toHaveLength(0);
    writeFileSync(registry, JSON.stringify({ bindings: [] }));
    expect(await host.startFolder(brain)).toMatch(/^http/);
  }, 60000);

  test('Stable warns about an unreadable OSS registry and opens its local brain', async () => {
    const brain = await folderBrain('local');
    const registry = join(home, '.openknowledge-oss', 'background', 'folder-bindings.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, '{');
    const warnings: string[] = [];
    const { supervisor: host } = supervisor({ warn: (message) => warnings.push(message) });
    const url = await host.startFolder(brain);
    expect(readServerLock(brain.lockDir)).toMatchObject({ channel: 'stable', url });
    expect(warnings).toEqual([expect.stringContaining(registry)]);
    expect(readFileSync(registry, 'utf8')).toBe('{');
  }, 60_000);

  test('OSS refuses an unreadable Stable registry before starting a child', async () => {
    const brain = await folderBrain('handoff');
    const registry = join(home, '.openknowledge', 'background', 'folder-bindings.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, '{');
    const { supervisor: host, spawned } = supervisor({ channel: 'oss' });
    await expect(host.startFolder(brain)).rejects.toThrow(/Stable/);
    expect(spawned).toHaveLength(0);
  });

  test('a server held by another channel is refused, never adopted or signalled', async () => {
    const brain = await folderBrain('notes');
    const running = await startExternalHost(brain);
    const { supervisor: host, spawned } = supervisor({ channel: 'cloud' });
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(OtherChannelHolderError);
    expect(spawned).toEqual([]);
    expect((await fetch(`${running.url}/v1/brains/local/bootstrap`)).status).toBe(200);
  }, 60_000);

  test('holding a brain for deletion asks only a server of that brain to stop, never another brain now served at its old folder', async () => {
    const brain = await folderBrain('notes');
    const running = await startExternalHost(brain);
    const retired: string[] = [];
    const { supervisor: host } = supervisor({
      fetch: (input, init) => {
        if (String(input).endsWith('/v1/local/server/retire')) {
          retired.push(String(input));
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return fetch(input, init);
      },
    });
    expect(await host.startFolder(brain)).toBe(running.url);
    await running.close();
    const holdLock = (brainId: string, url: string) => {
      acquireLockForChild(brain.lockDir, brain.projectRoot, url, process.pid, brainId);
      writeFileSync(join(brain.lockDir, RETIRE_SECRET_FILE), 'holder-secret\n');
    };
    const take = () => ({ release: () => undefined });
    try {
      holdLock(randomUUID(), 'http://127.0.0.1:9/');
      expect(await host.stopAndHold(brain.projectId, undefined, take)).toMatchObject({
        kind: 'held',
      });
      expect(retired).toEqual([]);
      releaseServerLock(brain.lockDir);

      holdLock(brain.projectId, 'http://127.0.0.1:10/');
      expect(await host.stopAndHold(brain.projectId, undefined, take)).toEqual({
        kind: 'not-stopped',
        cause: null,
        message: expect.stringContaining('HTTP 404'),
      });
      expect(retired).toEqual(['http://127.0.0.1:10/v1/local/server/retire']);
    } finally {
      releaseServerLock(brain.lockDir);
      host.close();
    }
  }, 60_000);

  test('holding a brain for deletion is refused when its server does not finish stopping in time', async () => {
    const brain = await folderBrain('notes');
    let retireAsked = false;
    let skew = 0;
    const { supervisor: host } = supervisor({
      now: () => {
        if (retireAsked) skew += STOP_RETIRE_WAIT_MS;
        return Date.now() + skew;
      },
      fetch: (input, init) => {
        if (!String(input).endsWith('/v1/local/server/retire')) return fetch(input, init);
        retireAsked = true;
        return Promise.resolve(Response.json({ accepted: true }));
      },
    });
    acquireLockForChild(
      brain.lockDir,
      brain.projectRoot,
      'http://127.0.0.1:10/',
      process.pid,
      brain.projectId,
    );
    writeFileSync(join(brain.lockDir, RETIRE_SECRET_FILE), 'holder-secret\n');
    try {
      expect(
        await host.stopAndHold(brain.projectId, folderTarget(brain), () => ({
          release: () => undefined,
        })),
      ).toEqual({
        kind: 'not-stopped',
        cause: null,
        message: expect.stringContaining('did not stop in time'),
      });
      expect(retireAsked).toBe(true);
    } finally {
      releaseServerLock(brain.lockDir);
      host.close();
    }
  }, 60_000);

  test('holding a brain for deletion is refused when its server goes away without answering the stop request', async () => {
    const brain = await folderBrain('notes');
    let retireAsked = false;
    const { supervisor: host } = supervisor({
      fetch: (input, init) => {
        if (!String(input).endsWith('/v1/local/server/retire')) return fetch(input, init);
        retireAsked = true;
        releaseServerLock(brain.lockDir);
        return Promise.reject(new TypeError('fetch failed'));
      },
    });
    acquireLockForChild(
      brain.lockDir,
      brain.projectRoot,
      'http://127.0.0.1:10/',
      process.pid,
      brain.projectId,
    );
    writeFileSync(join(brain.lockDir, RETIRE_SECRET_FILE), 'holder-secret\n');
    try {
      expect(
        await host.stopAndHold(brain.projectId, folderTarget(brain), () => ({
          release: () => undefined,
        })),
      ).toEqual({ kind: 'not-stopped', cause: null, message: expect.any(String) });
      expect(retireAsked).toBe(true);
    } finally {
      releaseServerLock(brain.lockDir);
      host.close();
    }
  }, 60_000);

  test('holding a brain for deletion while its adopted server is already stopping waits for that stop and is refused when it could not save everything', async () => {
    const brain = await folderBrain('notes');
    let closing: Promise<void> | undefined;
    let running: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    running = await startExternalHost(brain, {
      onRetireRequested: () => {
        closing = running?.close();
      },
    });
    const { promise: answered, resolve: retireAnswered } = Promise.withResolvers<void>();
    const { promise: held, resolve: resumeRetire } = Promise.withResolvers<void>();
    const { supervisor: host } = supervisor({
      fetch: async (input, init) => {
        if (!String(input).endsWith('/v1/local/server/retire')) return fetch(input, init);
        const response = await fetch(input, init);
        retireAnswered();
        await held;
        return response;
      },
    });
    try {
      expect(await host.startFolder(brain)).toBe(running.url);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      mkdirSync(join(brain.lockDir, 'removed-docs.json.tmp'));
      const stopping = host.stop(brain.projectId);
      await answered;
      await expect(closing).rejects.toThrow('SQLite shutdown failed');
      expect(readServerLock(brain.lockDir)).toBeNull();

      const holding = host.stopAndHold(brain.projectId, folderTarget(brain), () => ({
        release: () => undefined,
      }));
      resumeRetire();
      expect(await stopping).toMatchObject({ kind: 'retired', clean: false });
      expect(await holding).toEqual({
        kind: 'not-stopped',
        cause: null,
        message: expect.stringContaining('removed-docs.json.tmp'),
      });
    } finally {
      resumeRetire();
      host.close();
    }
  }, 60_000);

  describe('a delete with the folder kept', () => {
    function deletion(
      host: BrainSupervisor,
      during: {
        readonly lookup?: () => Promise<void>;
        readonly beforeStop?: () => void;
        readonly stopping?: () => void;
      } = {},
    ) {
      const pool = heldBrainChecks({
        env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
        cwd: home,
        discovery: { stateRoot: join(home, '.openknowledge') },
      });
      closers.push(() => pool.close());
      return createLocalBrainDeletion({
        stateRoot: join(home, '.openknowledge'),
        supervisor: {
          holdOff: (brainId) => host.holdOff(brainId),
          stopAndHold: (...args) => {
            during.beforeStop?.();
            const holding = host.stopAndHold(...args);
            during.stopping?.();
            return holding;
          },
        },
        lookup: async (brainId, signal) => {
          const found = await pool.checks.lookup(brainId, signal);
          await during.lookup?.();
          return found;
        },
        place: pool.checks.place,
        checkFolder: pool.checks.folder,
        holdChecksDuring: pool.checks.holdChecksDuring,
        forgetSettings: async () => ({ kind: 'unchanged' }),
        listChanged: () => undefined,
        logger: { info: () => undefined, warn: () => undefined },
      });
    }

    test('a move to Cloud in progress blocks deletion before the conversion marker exists', async () => {
      const brain = await folderBrain('notes');
      const { supervisor: host } = supervisor();
      const move = FolderLock.holdBrainLifecycle({
        projectId: brain.projectId,
        stateDir: join(home, '.openknowledge'),
      });
      if ('heldBy' in move) throw new Error('The move could not reserve the brain.');
      try {
        expect(
          await deletion(host).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null),
        ).toMatchObject({
          kind: 'refused',
          refusal: { reason: 'busy' },
        });
        expect(existsSync(join(brain.directory, 'project.sqlite'))).toBe(true);
      } finally {
        move.release();
      }
    }, 60_000);

    test.each(['converting', 'converted'] as const)(
      'a %s brain cannot be deleted by its old id',
      async (state) => {
        const brain = await folderBrain('notes');
        const { supervisor: host } = supervisor();
        const { contentRoot, projectId: brainId } = brain;
        const target = {
          stateRoot: join(home, '.openknowledge'),
          projectUrl: 'https://openknowledge.ai/p/acme/notes',
          cloudProjectId: 'cloud-project-1',
          attemptId: 'attempt-1',
        };
        await markBrainConverting(contentRoot, target);
        if (state === 'converted') await markBrainConverted(contentRoot, target);
        const trash = vi.fn(async () => ({ kind: 'moved' as const }));
        const service = deletion(host);
        for (const moveFolderToTrash of [true, false]) {
          expect(await service.delete({ brainId, moveFolderToTrash }, trash)).toMatchObject({
            kind: 'refused',
            refusal: {
              reason: state === 'converted' ? 'not-on-this-computer' : 'cloud-move-incomplete',
            },
          });
        }
        expect(trash).not.toHaveBeenCalled();
        expect(existsSync(join(brain.directory, 'project.sqlite'))).toBe(true);
      },
      60_000,
    );

    test('an unreadable move record protects its own store without blocking another delete', async () => {
      const brain = await folderBrain('notes');
      const other = await folderBrain('other');
      const { supervisor: host } = supervisor();
      const stateRoot = join(home, '.openknowledge');
      const path = conversionRecordPath(stateRoot, brain.contentRoot);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{');
      const service = deletion(host);
      expect(
        await service.delete({ brainId: brain.projectId, moveFolderToTrash: false }, null),
      ).toMatchObject({
        kind: 'refused',
        refusal: {
          reason: 'cloud-move-status-unknown',
          message: expect.stringContaining('could not verify'),
        },
      });
      expect(existsSync(join(brain.directory, 'project.sqlite'))).toBe(true);
      expect(
        await service.delete({ brainId: other.projectId, moveFolderToTrash: false }, null),
      ).toMatchObject({ kind: 'deleted' });
    }, 60_000);

    test('a move awaiting recovery stays protected while its original folder is disconnected', async () => {
      const brain = await folderBrain('notes');
      const { supervisor: host } = supervisor();
      await markBrainConverting(brain.contentRoot, {
        stateRoot: join(home, '.openknowledge'),
        projectUrl: 'https://openknowledge.ai/p/acme/notes',
        cloudProjectId: 'cloud-project-1',
        attemptId: 'attempt-1',
      });
      renameSync(brain.contentRoot, `${brain.contentRoot}-offline`);
      expect(
        await deletion(host).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null),
      ).toMatchObject({
        kind: 'refused',
        refusal: {
          reason: 'cloud-move-incomplete',
          message: expect.stringContaining('original folder'),
        },
      });
      expect(existsSync(join(brain.directory, 'project.sqlite'))).toBe(true);
    }, 60_000);

    test('a file in place of the folder cannot be reported as kept', async () => {
      const brain = await folderBrain('notes');
      const { supervisor: host } = supervisor();
      renameSync(brain.contentRoot, `${brain.contentRoot}-moved`);
      writeFileSync(brain.contentRoot, 'unrelated');
      expect(
        await deletion(host).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null),
      ).toEqual({
        kind: 'deleted',
        folder: { path: brain.contentRoot, outcome: 'unconfirmed' },
      });
      expect(readFileSync(brain.contentRoot, 'utf8')).toBe('unrelated');
    }, 60_000);

    function neverReadyServer(file: string, options: SpawnOptions) {
      return spawn(
        file,
        ['-e', `setInterval(() => process.ppid === ${process.pid} || process.exit(), 1_000)`],
        options,
      );
    }

    async function uncleanExternalHost(brain: FolderBrain) {
      let closing: Promise<void> | undefined;
      let running: Awaited<ReturnType<typeof startExternalHost>> | undefined;
      running = await startExternalHost(brain, {
        onRetireRequested: () => {
          closing = running?.close();
          closing?.catch(() => undefined);
        },
      });
      mkdirSync(join(brain.lockDir, 'removed-docs.json.tmp'));
      return { running, closed: () => closing };
    }

    function heldRetire() {
      const { promise: answered, resolve: retireAnswered } = Promise.withResolvers<void>();
      const { promise: held, resolve: resume } = Promise.withResolvers<void>();
      const fetchThatHolds = async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).endsWith('/v1/local/server/retire')) return fetch(input, init);
        const response = await fetch(input, init);
        retireAnswered();
        await held;
        return response;
      };
      return { fetch: fetchThatHolds, answered, resume };
    }

    test('keeps the store when a stop under way as it is asked ends uncleanly while the brain is being looked up', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const server = await uncleanExternalHost(brain);
      const retire = heldRetire();
      const { supervisor: host } = supervisor({ fetch: retire.fetch });
      const { promise: lookedUp, resolve: enteredLookup } = Promise.withResolvers<void>();
      const { promise: lookupMayEnd, resolve: endLookup } = Promise.withResolvers<void>();
      try {
        expect(await host.startFolder(brain)).toBe(server.running.url);
        const stopping = host.stop(brain.projectId);
        await retire.answered;
        await expect(server.closed()).rejects.toThrow('SQLite shutdown failed');

        const deleting = deletion(host, {
          lookup: () => {
            enteredLookup();
            return lookupMayEnd;
          },
        }).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null);
        await lookedUp;
        retire.resume();
        expect(await stopping).toMatchObject({ kind: 'retired', clean: false });
        endLookup();

        expect(await deleting).toEqual({
          kind: 'refused',
          refusal: {
            reason: 'not-stopped',
            cause: null,
            message: expect.stringContaining('removed-docs.json.tmp'),
          },
        });
        expect(existsSync(store)).toBe(true);
      } finally {
        retire.resume();
        endLookup();
        host.close();
      }
    }, 60_000);

    for (const stop of ['restart', 'replacement'] as const) {
      test(`keeps the store when a ${stop} stops the brain's server uncleanly as the delete arrives`, async () => {
        const brain = await folderBrain('notes');
        const store = join(brain.directory, 'project.sqlite');
        const server = await uncleanExternalHost(brain);
        const retire = heldRetire();
        const { supervisor: host } = supervisor({
          fetch: retire.fetch,
          ...(stop === 'replacement' ? { runtimeVersion: '999.0.0' } : {}),
        });
        const { promise: holding, resolve: enteredStop } = Promise.withResolvers<void>();
        try {
          const starting = host.startBrain({
            target: folderTarget(brain),
            ...(stop === 'restart' ? { restart: true } : {}),
          });
          await retire.answered;
          await expect(server.closed()).rejects.toThrow('SQLite shutdown failed');

          const deleting = deletion(host, { stopping: enteredStop }).delete(
            { brainId: brain.projectId, moveFolderToTrash: false },
            null,
          );
          await holding;
          retire.resume();
          await starting;

          expect(await deleting).toEqual({
            kind: 'refused',
            refusal: {
              reason: 'not-stopped',
              cause: null,
              message: expect.stringContaining('removed-docs.json.tmp'),
            },
          });
          expect(existsSync(store)).toBe(true);
        } finally {
          retire.resume();
          host.close();
        }
      }, 60_000);
    }

    test('keeps the store when the serving child it spawned lost its lock record and had to be ended by a signal', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { supervisor: host, children } = supervisor();
      await host.startFolder(brain);
      expect(readServerLock(brain.lockDir)?.pid).toBe(children[0]?.pid);
      renameSync(join(brain.lockDir, 'server.lock'), join(brain.lockDir, 'server.lock.moved'));
      expect(readServerLock(brain.lockDir)).toBeNull();

      const reply = await deletion(host).delete(
        { brainId: brain.projectId, moveFolderToTrash: false },
        null,
      );

      expect(reply).toEqual({
        kind: 'refused',
        refusal: {
          reason: 'not-stopped',
          cause: null,
          message: expect.stringContaining('was sent a signal'),
        },
      });
      expect(existsSync(store)).toBe(true);
    }, 60_000);

    test('keeps the store when a stop that had already signalled the serving child ends while the brain is being looked up', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { promise: signalled, resolve: sawSignal } = Promise.withResolvers<void>();
      const { supervisor: host, children } = supervisor({
        log: (line) => {
          if (line.startsWith("sent SIGTERM to notes's server")) sawSignal();
        },
      });
      await host.startFolder(brain);
      expect(readServerLock(brain.lockDir)?.pid).toBe(children[0]?.pid);
      renameSync(join(brain.lockDir, 'server.lock'), join(brain.lockDir, 'server.lock.moved'));
      const stopping = host.stop(brain.projectId);
      await signalled;

      const reply = await deletion(host, {
        lookup: async () => {
          await stopping;
        },
      }).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null);

      expect(await stopping).toMatchObject({ kind: 'not-running', signalled: true });
      expect(reply).toEqual({
        kind: 'refused',
        refusal: {
          reason: 'not-stopped',
          cause: null,
          message: expect.stringContaining('was sent a signal'),
        },
      });
      expect(existsSync(store)).toBe(true);
    }, 60_000);

    for (const stop of ['restart', 'replacement'] as const) {
      test(`keeps the store when a ${stop} that had already stopped the brain's server uncleanly is still under way as the delete arrives`, async () => {
        const brain = await folderBrain('notes');
        const store = join(brain.directory, 'project.sqlite');
        const server = await uncleanExternalHost(brain);
        const { promise: spawnedNext, resolve: sawSpawn } = Promise.withResolvers<void>();
        const { supervisor: host } = supervisor({
          ...(stop === 'replacement' ? { runtimeVersion: '999.0.0' } : {}),
          spawn: (file, _args, options) => {
            const child = neverReadyServer(file, options);
            sawSpawn();
            return child;
          },
        });
        try {
          const starting = host.startBrain({
            target: folderTarget(brain),
            ...(stop === 'restart' ? { restart: true } : {}),
          });
          await spawnedNext;
          await expect(server.closed()).rejects.toThrow('SQLite shutdown failed');

          const reply = await deletion(host).delete(
            { brainId: brain.projectId, moveFolderToTrash: false },
            null,
          );
          await starting;

          expect(reply).toEqual({
            kind: 'refused',
            refusal: {
              reason: 'not-stopped',
              cause: null,
              message: expect.stringContaining('removed-docs.json.tmp'),
            },
          });
          expect(existsSync(store)).toBe(true);
        } finally {
          host.close();
        }
      }, 60_000);
    }

    test('keeps the store when a start that stops the server holding the brain is under way as the delete arrives', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const running = await startExternalHost(brain);
      const lock = readServerLock(brain.lockDir);
      expect(lock?.pid).toBe(process.pid);
      const { promise: holderStopAsked, resolve: askedToStopHolder } =
        Promise.withResolvers<void>();
      const { promise: holderMayStop, resolve: letHolderStop } = Promise.withResolvers<void>();
      const { promise: deleteStopping, resolve: enteredDeleteStop } = Promise.withResolvers<void>();
      const { supervisor: host } = supervisor({
        stopHolder: async () => {
          askedToStopHolder();
          await holderMayStop;
          await running.close();
          return { kind: 'stopped' };
        },
      });
      try {
        const starting = host.startBrain({
          target: folderTarget(brain),
          stopHolder: { pid: process.pid, channel: lock?.channel ?? null },
        });
        await holderStopAsked;

        const deleting = deletion(host, { stopping: enteredDeleteStop }).delete(
          { brainId: brain.projectId, moveFolderToTrash: false },
          null,
        );
        await deleteStopping;
        letHolderStop();
        await starting;

        expect(await deleting).toEqual({
          kind: 'refused',
          refusal: {
            reason: 'not-stopped',
            cause: null,
            message: expect.stringContaining('stopped by force'),
          },
        });
        expect(existsSync(store)).toBe(true);
      } finally {
        letHolderStop();
        host.close();
      }
    }, 60_000);

    test('removes the store when the delete arrives while the server of the brain is still starting', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { promise: spawned, resolve: sawSpawn } = Promise.withResolvers<void>();
      const { supervisor: host } = supervisor({
        spawn: (file, _args, options) => {
          const child = spawn(file, ['-e', 'setInterval(() => undefined, 1_000)'], options);
          sawSpawn();
          return child;
        },
      });
      try {
        const starting = host.startFolder(brain).catch((error: unknown) => error);
        await spawned;

        const reply = await deletion(host).delete(
          { brainId: brain.projectId, moveFolderToTrash: false },
          null,
        );
        await starting;

        expect(reply).toEqual({
          kind: 'deleted',
          folder: { path: brain.contentRoot, outcome: 'kept' },
        });
        expect(existsSync(store)).toBe(false);
      } finally {
        host.close();
      }
    }, 60_000);

    test('removes the store when the delete stops a starting server whose lock has no address yet', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { promise: spawned, resolve: sawSpawn } = Promise.withResolvers<ChildProcess>();
      const { promise: stopBegun, resolve: beginStop } = Promise.withResolvers<void>();
      const { supervisor: host } = supervisor({
        waitBetweenImportReads: (ms) => stopBegun.then(() => sleep(ms)),
        spawn: (file, _args, options) => {
          const child = neverReadyServer(file, options);
          sawSpawn(child);
          return child;
        },
      });
      const atStop: {
        lock?: ReturnType<typeof readServerLock>;
        serving?: string;
      } = {};
      try {
        const starting = host.startFolder(brain).catch((error: unknown) => error);
        const child = await spawned;
        if (child.pid === undefined) throw new Error('the starting server has no pid');
        acquireLockForChild(brain.lockDir, brain.projectRoot, null, child.pid, brain.projectId);

        const reply = await deletion(host, {
          beforeStop: () => {
            atStop.lock = readServerLock(brain.lockDir);
            atStop.serving = host.status()[0]?.serving;
            beginStop();
          },
        }).delete({ brainId: brain.projectId, moveFolderToTrash: false }, null);

        expect(atStop.serving).toBe('starting');
        expect(atStop.lock).toMatchObject({ pid: child.pid, port: 0 });
        expect(atStop.lock?.url).toBeUndefined();
        expect(reply).toEqual({
          kind: 'deleted',
          folder: { path: brain.contentRoot, outcome: 'kept' },
        });
        expect(existsSync(store)).toBe(false);
        expect(await starting).toMatchObject({
          message: expect.stringContaining('it is stopping'),
        });
        expect(child.signalCode ?? child.exitCode).not.toBeNull();
      } finally {
        beginStop();
        host.close();
      }
    }, 60_000);

    test('removes the store when a stop that had to signal the serving child ended before the delete began', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { supervisor: host, children } = supervisor();
      await host.startFolder(brain);
      expect(readServerLock(brain.lockDir)?.pid).toBe(children[0]?.pid);
      renameSync(join(brain.lockDir, 'server.lock'), join(brain.lockDir, 'server.lock.moved'));
      expect(await host.stop(brain.projectId)).toMatchObject({
        kind: 'not-running',
        signalled: true,
      });

      const reply = await deletion(host).delete(
        { brainId: brain.projectId, moveFolderToTrash: false },
        null,
      );

      expect(reply).toEqual({
        kind: 'deleted',
        folder: { path: brain.contentRoot, outcome: 'kept' },
      });
      expect(existsSync(store)).toBe(false);
    }, 60_000);

    test('removes the store when no server of the brain is running', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      const { supervisor: host } = supervisor();

      const reply = await deletion(host).delete(
        { brainId: brain.projectId, moveFolderToTrash: false },
        null,
      );

      expect(reply).toEqual({
        kind: 'deleted',
        folder: { path: brain.contentRoot, outcome: 'kept' },
      });
      expect(existsSync(store)).toBe(false);
    }, 60_000);

    test('answers already_gone for a folder removed before the delete, and still removes the store', async () => {
      const brain = await folderBrain('notes');
      const store = join(brain.directory, 'project.sqlite');
      rmSync(brain.contentRoot, { recursive: true, force: true });
      const { supervisor: host } = supervisor();

      const reply = await deletion(host).delete(
        { brainId: brain.projectId, moveFolderToTrash: false },
        null,
      );

      expect(reply).toEqual({
        kind: 'deleted',
        folder: { path: brain.contentRoot, outcome: 'already_gone' },
      });
      expect(existsSync(store)).toBe(false);
    }, 60_000);
  });

  test('stopAll does not retire a foreign holder while its rejected start is pending', async () => {
    const brain = await folderBrain('notes');
    let running: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    running = await startExternalHost(brain, {
      onRetireRequested: () => void running?.close(),
    });
    let retireRequests = 0;
    const { supervisor: host, spawned } = supervisor({
      channel: 'cloud',
      fetch: (input, init) => {
        if (String(input).endsWith('/v1/local/server/retire')) retireRequests++;
        return fetch(input, init);
      },
    });
    const starting = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    await host.stopAll();
    expect(await starting).toBeInstanceOf(OtherChannelHolderError);
    const lock = readServerLock(brain.lockDir);
    const response = await fetch(`${running.url}/v1/brains/local/bootstrap`).catch(() => null);
    expect({
      retireRequests,
      lockUrl: lock?.url ?? null,
      responseStatus: response?.status ?? null,
    }).toEqual({
      retireRequests: 0,
      lockUrl: running.url,
      responseStatus: 200,
    });
    expect(spawned).toEqual([]);
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
  }, 60_000);

  test('a child that keeps crashing trips the breaker until a manual restart', async () => {
    const brain = await folderBrain('notes');
    let attempts = 0;
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        attempts++;
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
    });
    for (let index = 0; index < 3; index++)
      await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(host.status()[0]).toMatchObject({ serving: 'crashed' });
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(ChildCrashLoopError);
    expect(attempts).toBe(3);
    const pending = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    await host.stopAll();
    expect(await pending).toBeInstanceOf(ChildCrashLoopError);
    expect(host.status()[0]).toMatchObject({ serving: 'crashed' });
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(ChildCrashLoopError);
    expect(attempts).toBe(3);
    host.restart(brain.projectId);
    await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(attempts).toBe(4);
  }, 60_000);

  test('a server that keeps stopping because its folder is gone is not counted toward the crash limit and can still be started', async () => {
    const brain = await folderBrain('notes');
    let attempts = 0;
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        attempts++;
        return spawn(file, ['-e', `process.exit(${BRAIN_SERVER_FOLDER_GONE_EXIT_CODE})`], options);
      },
    });
    for (let index = 0; index <= CHILD_CRASH_LIMIT; index++)
      await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(host.status()[0]).toMatchObject({ serving: 'stopped' });
    await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(attempts).toBe(CHILD_CRASH_LIMIT + 2);
  }, 60_000);

  test('a first brain tool call reports a pre-ready child exit rather than a closed lease', async () => {
    const brain = await folderBrain('notes');
    let local: LocalBrains | undefined;
    let attempts = 0;
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        attempts++;
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
      onKeepaliveReleased: (brainId) => {
        released.push(brainId);
        local?.releaseBrain(brainId);
      },
    });
    local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => host.startFolder(entry),
      keepalive: false,
      log: () => undefined,
    });
    const [target] = await local.list();
    try {
      const result = await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: { name: 'test-agent', version: '1' },
        signal: new AbortController().signal,
      });
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('Missing tool error');
      expect(JSON.parse(content.text).error).toMatchObject({
        code: 'brain-unavailable',
        message: expect.stringMatching(/could not be started: it exited with code 1/),
        retryable: true,
      });
      expect(attempts).toBe(2);
      expect(released).toEqual([]);
    } finally {
      await local.close();
    }
  }, 30_000);

  test("an agent's call to a folder whose server refuses it reports the server's own reason", async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'hello.md'), '# Hello\n');
    const init = initFolderInChild(folder, {
      env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
    });
    expect(init.status, init.stderr).toBe(0);
    const lockDir = resolveLockDir(folder);
    const newerFormat = LOCATOR_VERSION_CEILING + 1;
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, brainLocatorFileName('stable')),
      JSON.stringify({
        formatVersion: newerFormat,
        projectId: randomUUID(),
        generation: randomUUID(),
      }),
    );
    const { supervisor: host } = supervisor();
    const brain: ImportedLocalBrain = {
      kind: 'imported',
      scope: 'this-device',
      alias: 'notes',
      projectId: randomUUID(),
      directory: join(home, 'local-store'),
      databasePath: join(home, 'local-store', 'project.sqlite'),
      contentRoot: folder,
      projectRoot: folder,
      lockDir,
    };
    const local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => host.startFolder(entry),
      keepalive: false,
      log: () => undefined,
    });
    const [target] = await local.list();
    try {
      const result = await local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: { name: 'test-agent', version: '1' },
        signal: new AbortController().signal,
      });
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('Missing tool error');
      expect(JSON.parse(content.text).error).toMatchObject({
        code: 'brain-unavailable',
        message: expect.stringContaining(new NewerBrainLocatorError(newerFormat).message),
      });
    } finally {
      await local.close();
    }
  }, 60_000);

  test('a replacement launch clears the old pin before the new child is ready', async () => {
    const brain = await folderBrain('notes');
    const older = await startExternalHost(brain);
    const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
    const cleared = new Set<Parameters<typeof clearTimeout>[0]>();
    const schedule = globalThis.setTimeout;
    const cancel = globalThis.clearTimeout;
    const scheduled = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, ms, ...args) => {
        const handle = schedule(callback, ms, ...args);
        if (ms === BRAIN_KEEPALIVE_TTL_MS) callbacks.set(handle, () => callback(...args));
        return handle;
      });
    const cancelled = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
      cleared.add(handle);
      cancel(handle);
    });
    let child: ReturnType<typeof spawn> | undefined;
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        return child;
      },
    });
    try {
      expect(await host.startFolder(brain)).toBe(older.url);
      host.touch(brain.projectId);
      const oldPin = [...callbacks.keys()].at(-1);
      if (!oldPin) throw new Error('Missing predecessor pin');
      await older.close();
      const replacement = host.startFolder(brain).catch(() => undefined);
      await expect.poll(() => host.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
      expect(cleared.has(oldPin)).toBe(true);
      child?.kill('SIGTERM');
      await replacement;
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      scheduled.mockRestore();
      cancelled.mockRestore();
    }
  }, 30_000);

  test('an explicit stop cancels a pending first brain call without a pin', async () => {
    const brain = await folderBrain('notes');
    let local: LocalBrains | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        return child;
      },
      onKeepaliveReleased: (brainId) => local?.releaseBrain(brainId),
    });
    local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => host.startFolder(entry),
      keepalive: false,
      log: () => undefined,
    });
    const [target] = await local.list();
    const pending = local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      client: { name: 'test-agent', version: '1' },
      signal: new AbortController().signal,
    });
    try {
      await expect.poll(() => host.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
      await host.stop(brain.projectId);
      const result = await pending;
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('Missing tool error');
      expect(JSON.parse(content.text).error).toMatchObject({
        code: 'brain-unavailable',
        message: 'The local brain connection has closed.',
        retryable: false,
      });
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await local.close();
    }
  }, 30_000);

  test('repeated pre-ready stops remain stopped without tripping the crash breaker', async () => {
    const brain = await folderBrain('notes');
    const children: ReturnType<typeof spawn>[] = [];
    const logs: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        children.push(child);
        return child;
      },
      log: (message) => logs.push(message),
    });
    try {
      for (let index = 0; index < 4; index++) {
        const starting = host.startFolder(brain).then(
          () => undefined,
          (error: unknown) => error,
        );
        await expect.poll(() => host.status()[0]?.serving).toBe('starting');
        expect((await host.stop(brain.projectId)).signalled).toBe(true);
        expect(await starting).toBeInstanceOf(Error);
        expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
        expect(host.status()[0]?.reason).toBeUndefined();
      }
      expect(children).toHaveLength(4);
      expect(logs.filter((line) => line.includes('exited unexpectedly'))).toEqual([]);
    } finally {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
  }, 45_000);

  test('a stop that lands while the start prepares its log directory spawns nothing', async () => {
    const brain = await folderBrain('notes');
    const registryPath = join(home, 'server-authority.sqlite');
    const registryInit = join(home, 'registry-init');
    mkdirSync(registryInit);
    acquireServerAuthority({
      scope: { kind: 'tree', path: registryInit, excluded: [] },
      projectDir: registryInit,
      serverInstanceId: randomUUID(),
      registryPath,
    }).release();
    const children: ChildProcess[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const child = spawn(file, [...args], options);
        children.push(child);
        return child;
      },
    });
    const contender = new DatabaseSync(registryPath);
    contender.exec('BEGIN IMMEDIATE');
    try {
      const starting = host.startFolder(brain).then(
        () => undefined,
        (error: unknown) => error,
      );
      await new Promise((resolve) => setImmediate(resolve));
      const stopping = host.stop(brain.projectId);
      contender.close();
      expect((await stopping).kind).toBe('not-running');
      expect(await starting).toBeInstanceOf(Error);
      expect(children.map((child) => child.pid)).toEqual([]);
      expect(readServerLock(brain.lockDir)).toBeNull();
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    } finally {
      if (contender.isOpen) contender.close();
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
  }, 45_000);

  test('a stop during older-host retirement waits out the start and spawns no replacement', async () => {
    const brain = await folderBrain('notes');
    let older: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    older = await startExternalHost(brain, {
      onRetireRequested: () => void older?.close(),
    });
    const { promise: retiring, resolve: entered } = Promise.withResolvers<void>();
    const { promise: held, resolve: resume } = Promise.withResolvers<void>();
    const children: ReturnType<typeof spawn>[] = [];
    const logs: string[] = [];
    const { supervisor: host } = supervisor({
      runtimeVersion: '999.0.0',
      readyTimeoutMs: 500,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith('/v1/local/server/retire')) {
          entered();
          await held;
        }
        return response;
      },
      spawn: (file, _args, options) => {
        const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        children.push(child);
        return child;
      },
      log: (message) => logs.push(message),
    });
    const starting = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await retiring;
      await expect.poll(() => readServerLock(brain.lockDir)).toBeNull();
      let stopSettled = false;
      const stopping = host.stop(brain.projectId).then((result) => {
        stopSettled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stopSettled).toBe(false);
      resume();
      expect((await stopping).kind).toBe('not-running');
      expect(await starting).toBeInstanceOf(Error);
      expect(children).toEqual([]);
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      expect(host.status()[0]?.reason).toBeUndefined();
      expect(logs.filter((line) => line.includes('exited unexpectedly'))).toEqual([]);
    } finally {
      resume();
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
  }, 45_000);

  test('stopAll also waits for a start held inside older-host retirement', async () => {
    const brain = await folderBrain('notes');
    let older: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    older = await startExternalHost(brain, {
      onRetireRequested: () => void older?.close(),
    });
    const { promise: retiring, resolve: entered } = Promise.withResolvers<void>();
    const { promise: held, resolve: resume } = Promise.withResolvers<void>();
    const children: ChildProcess[] = [];
    const { supervisor: host } = supervisor({
      runtimeVersion: '999.0.0',
      readyTimeoutMs: 500,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith('/v1/local/server/retire')) {
          entered();
          await held;
        }
        return response;
      },
      spawn: (file, _args, options) => {
        const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        children.push(child);
        return child;
      },
    });
    const starting = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await retiring;
      await expect.poll(() => readServerLock(brain.lockDir)).toBeNull();
      const stopping = host.stopAll();
      resume();
      await stopping;
      expect(await starting).toBeInstanceOf(Error);
      expect(children).toEqual([]);
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    } finally {
      resume();
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
  }, 45_000);

  test('stopping a pre-ready child after retiring another holder does not leave it serving', async () => {
    const brain = await folderBrain('notes');
    const releasePath = join(home, 'release-child');
    let child: ChildProcess | undefined;
    let other: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const script = `
          import { existsSync } from 'node:fs';
          while (!existsSync(${JSON.stringify(releasePath)}))
            await new Promise((resolve) => setTimeout(resolve, 10));
          process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
          await import(${JSON.stringify(CLI_ENTRY_URL)});
        `;
        child = spawn(file, ['--input-type=module', '-e', script], options);
        return child;
      },
    });
    const starting = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await expect.poll(() => host.status()[0]?.serving).toBe('starting');
      other = await startExternalHost(brain, {
        onRetireRequested: () => void other?.close(),
      });
      expect(readServerLock(brain.lockDir)?.pid).toBe(process.pid);
      expect(child?.pid).not.toBe(process.pid);
      const stopping = host.stop(brain.projectId);
      await expect
        .poll(
          () =>
            host.status()[0]?.serving === 'stopped' ||
            (child !== undefined && (child.exitCode !== null || child.signalCode !== null)),
        )
        .toBe(true);
      expect(readServerLock(brain.lockDir)).toBeNull();
      writeFileSync(releasePath, 'go');
      const outcome = await stopping;
      expect(await starting).toBeInstanceOf(Error);
      const lock = readServerLock(brain.lockDir);
      const response = lock?.url ? await fetch(`${lock.url}/v1/brains/local/bootstrap`) : undefined;
      expect({
        outcome,
        childAlive: child?.exitCode === null && child.signalCode === null,
        lockPid: lock?.pid ?? null,
        responseStatus: response?.status ?? null,
      }).toMatchObject({
        childAlive: false,
        lockPid: null,
        responseStatus: null,
      });
      expect(outcome).toMatchObject({ kind: 'retired', signalled: true });
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      expect(host.status()[0]?.reason).toBeUndefined();
    } finally {
      writeFileSync(releasePath, 'go');
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      await other?.close();
    }
  }, 60_000);

  test('a child publishing its lock during stop leaves no residual starting record', async () => {
    const brain = await folderBrain('notes');
    const releasePath = join(home, 'publish-child-lock');
    let child: ChildProcess | undefined;
    let other: Awaited<ReturnType<typeof startExternalHost>> | undefined;
    const { promise: retiring, resolve: entered } = Promise.withResolvers<void>();
    const { promise: held, resolve: resume } = Promise.withResolvers<void>();
    let afterRetireAnswer = false;
    let retireClockReads = 0;
    const { supervisor: host } = supervisor({
      now: () => {
        if (!afterRetireAnswer) return Date.now();
        return ++retireClockReads === 1 ? 0 : Number.MAX_SAFE_INTEGER;
      },
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith('/v1/local/server/retire')) {
          entered();
          await held;
          afterRetireAnswer = true;
        }
        return response;
      },
      spawn: (file, args, options) => {
        const script = `
          import { existsSync } from 'node:fs';
          while (!existsSync(${JSON.stringify(releasePath)}))
            await new Promise((resolve) => setTimeout(resolve, 10));
          process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
          await import(${JSON.stringify(CLI_ENTRY_URL)});
        `;
        child = spawn(file, ['--input-type=module', '-e', script], options);
        return child;
      },
    });
    const starting = host.startFolder(brain).then(
      () => undefined,
      (error: unknown) => error,
    );
    let stopping: ReturnType<BrainSupervisor['stop']> | undefined;
    try {
      await expect.poll(() => host.status()[0]?.serving).toBe('starting');
      other = await startExternalHost(brain, {
        onRetireRequested: () => void other?.close(),
      });
      stopping = host.stop(brain.projectId);
      await retiring;
      await expect.poll(() => readServerLock(brain.lockDir)).toBeNull();
      writeFileSync(releasePath, 'go');
      const startError = await starting;
      expect(startError).toBeInstanceOf(Error);
      expect((startError as Error).message).toContain('it is stopping');
      const childLock = readServerLock(brain.lockDir);
      expect(childLock?.pid).toBe(child?.pid);
      expect((await fetch(`${childLock?.url}/v1/brains/local/bootstrap`)).status).toBe(200);
      resume();
      expect(await stopping).toMatchObject({ kind: 'timeout', signalled: true });
      expect(child !== undefined && (child.exitCode !== null || child.signalCode !== null)).toBe(
        true,
      );
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      expect(host.status()[0]?.url).toBeUndefined();
      expect(host.status()[0]?.reason).toBeUndefined();
    } finally {
      resume();
      writeFileSync(releasePath, 'go');
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      await stopping?.catch(() => undefined);
      await other?.close();
    }
  }, 60_000);

  test('an established spawned host exit releases its active pin immediately', async () => {
    const brain = await folderBrain('notes');
    let child: ReturnType<typeof spawn> | undefined;
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        child = spawn(file, [...args], options);
        return child;
      },
      onKeepaliveReleased: (brainId) => released.push(brainId),
    });
    await host.startFolder(brain);
    host.touch(brain.projectId);
    if (!child) throw new Error('Host child was not spawned');
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()));
    expect(child.kill('SIGTERM')).toBe(true);
    await exited;
    expect(released).toEqual([brain.projectId]);
  }, 60_000);

  test('an old child exit cannot release leases owned by a replacement lock', async () => {
    const brain = await folderBrain('notes');
    const firstUrl = 'http://127.0.0.1:32101';
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null,
      signalCode: null,
      unref: () => undefined,
    }) as unknown as ChildProcess;
    const replacement = await startAnsweringHolder();
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: () => {
        acquireServerLock(brain.lockDir, {
          port: 32101,
          url: firstUrl,
          worktreeRoot: brain.projectRoot,
        });
        return child;
      },
      onKeepaliveReleased: (brainId) => released.push(brainId),
    });
    try {
      expect(await host.startFolder(brain)).toBe(firstUrl);
      host.touch(brain.projectId);
      releaseServerLock(brain.lockDir);
      acquireLockForChild(brain.lockDir, brain.projectRoot, replacement.url, replacement.pid);
      child.emit('exit', 0, null);
      expect([...released]).toEqual([]);
      expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
      expect(host.status()[0]?.reason).toBeUndefined();
      expect(await host.startFolder(brain)).toBe(replacement.url);
      expect(host.status()[0]).toMatchObject({ serving: 'running', owner: 'adopted' });
      expect([...released]).toEqual([]);
      expect(host.status()[0]).toMatchObject({ serving: 'running', owner: 'adopted' });
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await replacement.stop();
    }
  });

  test('a same-URL replacement with a different live pid keeps its adopted pin after the old child exits', async () => {
    const brain = await folderBrain('notes');
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null,
      signalCode: null,
      unref: () => undefined,
    }) as unknown as ChildProcess;
    const replacement = await startAnsweringHolder();
    const { url } = replacement;
    const released: string[] = [];
    const logs: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: () => {
        acquireServerLock(brain.lockDir, {
          port: Number(new URL(url).port),
          url,
          worktreeRoot: brain.projectRoot,
        });
        return child;
      },
      onKeepaliveReleased: (brainId) => released.push(brainId),
      log: (message) => logs.push(message),
    });
    try {
      expect(await host.startFolder(brain)).toBe(url);
      host.touch(brain.projectId);
      releaseServerLock(brain.lockDir);
      acquireLockForChild(brain.lockDir, brain.projectRoot, url, replacement.pid);
      child.emit('exit', 1, null);
      expect(released).toEqual([]);
      expect(logs).toContain('notes exited (code 1) after another live holder took its lock');
      expect(host.status()[0]).toMatchObject({ owner: null, serving: 'stopped' });
      expect(host.status()[0]?.reason).toBeUndefined();
      expect(await host.startFolder(brain)).toBe(url);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      host.touch(brain.projectId);
      expect(released).toEqual([]);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      expect(host.status()[0]?.reason).toBeUndefined();
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
      await replacement.stop();
    }
  });

  test('a spawned child that advertises a new port keeps its owned process', async () => {
    const brain = await folderBrain('notes');
    const firstUrl = 'http://127.0.0.1:32104';
    const secondUrl = 'http://127.0.0.1:32105';
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null,
      signalCode: null,
      unref: () => undefined,
    }) as unknown as ChildProcess;
    const { supervisor: host } = supervisor({
      spawn: () => {
        acquireServerLock(brain.lockDir, {
          port: 32104,
          url: firstUrl,
          worktreeRoot: brain.projectRoot,
        });
        return child;
      },
    });
    try {
      expect(await host.startFolder(brain)).toBe(firstUrl);
      updateServerLockPort(brain.lockDir, 32105, secondUrl);
      expect(await host.startFolder(brain)).toBe(secondUrl);
      expect(host.status()[0]).toMatchObject({ owner: 'spawned', serving: 'running' });
      expect(host.processes()).toEqual([
        expect.objectContaining({ pid: process.pid, kind: 'project-server' }),
      ]);
    } finally {
      host.close();
      releaseServerLock(brain.lockDir);
    }
  });

  test('a child exit delivered after stop stays stopped and permits external adoption', async () => {
    const brain = await folderBrain('notes');
    let child: ReturnType<typeof spawn> | undefined;
    let delayedExit = false;
    let exitNotice: ChildProcess | undefined;
    const released: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        child = spawn(file, [...args], options);
        const actual = child;
        const notice = new EventEmitter() as ChildProcess;
        Object.defineProperties(notice, {
          pid: { get: () => actual.pid },
          exitCode: { get: () => actual.exitCode },
          signalCode: { get: () => actual.signalCode },
        });
        notice.kill = (signal) => actual.kill(signal);
        notice.unref = () => actual.unref();
        actual.once('error', (error) => notice.emit('error', error));
        actual.once('exit', () => {
          delayedExit = true;
        });
        exitNotice = notice;
        return notice;
      },
      onKeepaliveReleased: (brainId) => released.push(brainId),
    });
    try {
      await host.startFolder(brain);
      host.touch(brain.projectId);
      expect((await host.stop(brain.projectId)).kind).toBe('retired');
      if (child?.exitCode === null && child.signalCode === null) await once(child, 'exit');
      const releaseCount = released.length;
      if (!delayedExit || !exitNotice) throw new Error('Old child exit was not captured');
      exitNotice.emit('exit', 1, null);
      expect(released).toHaveLength(releaseCount);
      expect(host.status()[0]).toMatchObject({ owner: null, serving: 'stopped' });
      expect(host.status()[0]?.reason).toBeUndefined();
      const replacement = await startExternalHost(brain);
      expect(await host.startFolder(brain)).toBe(replacement.url);
      host.touch(brain.projectId);
      expect(host.status()[0]).toMatchObject({ owner: 'adopted', serving: 'running' });
      expect(host.status()[0]?.reason).toBeUndefined();
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
  }, 60_000);

  test('a crash-paused brain starts again once the crash window has passed', async () => {
    const brain = await folderBrain('notes');
    let attempts = 0;
    let skipped = 0;
    const { supervisor: host } = supervisor({
      now: () => Date.now() + skipped,
      spawn: (file, _args, options) => {
        attempts++;
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
    });
    for (let index = 0; index < 3; index++)
      await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    await expect(host.startFolder(brain)).rejects.toThrow(/can start again in about 5 minutes\./);
    skipped = 5 * 60_000;
    await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(attempts).toBe(4);
  }, 60_000);

  test('a child that exits cleanly after becoming ready never trips the crash breaker', async () => {
    const brain = await folderBrain('notes');
    const children: ReturnType<typeof spawn>[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const child = spawn(file, [...args], options);
        children.push(child);
        return child;
      },
    });
    for (let index = 0; index < 3; index++) {
      await host.startFolder(brain);
      const child = children.at(-1);
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
        child?.once('exit', (code, signal) => done({ code, signal })),
      );
      child?.kill('SIGTERM');
      expect(await exited).toEqual({ code: 0, signal: null });
      await expect.poll(() => host.status()[0]?.serving).toBe('stopped');
    }
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    expect(host.status()[0]?.reason).toBeUndefined();
  }, 120_000);

  test('a child that becomes ready and then is killed reports no start failure', async () => {
    const brain = await folderBrain('notes');
    const children: ReturnType<typeof spawn>[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const child = spawn(file, [...args], options);
        children.push(child);
        return child;
      },
    });
    await host.startFolder(brain);
    expect(host.status()[0]).toMatchObject({ serving: 'running' });
    const child = children.at(-1);
    const exited = new Promise<NodeJS.Signals | null>((done) =>
      child?.once('exit', (_code, signal) => done(signal)),
    );
    child?.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');
    await expect.poll(() => host.status()[0]?.serving).not.toBe('running');
    expect(host.status()[0]?.startFailure).toBeUndefined();
  }, 60_000);

  test('a start refused before any launch is reported even when the brain was already stopped, and again when the same refusal repeats', async () => {
    const brain = await folderBrain('notes');
    const seen: string[] = [];
    let launches = 0;
    const { supervisor: host } = supervisor({
      channel: 'cloud',
      spawn: (file, _args, options) => {
        launches++;
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
      onServingChange: () => {
        const child = host.status()[0];
        seen.push(`${child?.serving}:${child?.startFailure?.kind ?? 'none'}`);
      },
    });
    await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(host.status()[0]).toMatchObject({
      serving: 'stopped',
      startFailure: { kind: 'start-timeout' },
    });
    await startExternalHost(brain);
    seen.length = 0;
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(OtherChannelHolderError);
    expect(seen).toEqual(['stopped:none', 'stopped:other-channel-holder']);
    seen.length = 0;
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(OtherChannelHolderError);
    expect(launches).toBe(1);
    expect(seen).toEqual(['stopped:none', 'stopped:other-channel-holder']);
  }, 60_000);

  test('a serving change is reported when it happens, including a child exiting with no request', async () => {
    const brain = await folderBrain('notes');
    const children: ReturnType<typeof spawn>[] = [];
    const seen: string[] = [];
    const { supervisor: host } = supervisor({
      spawn: (file, args, options) => {
        const child = spawn(file, [...args], options);
        children.push(child);
        return child;
      },
      onServingChange: () => seen.push(host.status()[0]?.serving ?? 'none'),
    });
    await host.startFolder(brain);
    expect(seen).toEqual(['starting', 'running']);

    seen.length = 0;
    const child = children.at(-1);
    if (child === undefined) throw new Error('the project server was never spawned');
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    expect(seen).toEqual(['stopped']);

    seen.length = 0;
    await host.startFolder(brain);
    await host.stop(brain.projectId);
    expect(seen).toEqual(['starting', 'running', 'stopped']);
  }, 120_000);

  test('a child that keeps exiting cleanly before it is ready trips the crash breaker', async () => {
    const brain = await folderBrain('notes');
    let attempts = 0;
    const { supervisor: host } = supervisor({
      spawn: (file, _args, options) => {
        attempts++;
        return spawn(file, ['-e', 'process.exit(0)'], options);
      },
    });
    for (let index = 0; index < 3; index++)
      await expect(host.startFolder(brain)).rejects.toThrow(/could not be started/);
    expect(host.status()[0]).toMatchObject({ serving: 'crashed' });
    await expect(host.startFolder(brain)).rejects.toBeInstanceOf(ChildCrashLoopError);
    expect(attempts).toBe(3);
  }, 60_000);

  test('an older server that accepts retirement but does not finish in time is not adopted as running', async () => {
    const brain = await folderBrain('notes');
    await startExternalHost(brain, { onRetireRequested: () => undefined });
    let clock = Date.now();
    const { supervisor: host, spawned } = supervisor({
      runtimeVersion: '999.0.0',
      now: () => {
        clock += 5_000;
        return clock;
      },
    });
    await expect(host.startFolder(brain)).rejects.toThrow(/still shutting down/);
    expect(spawned).toEqual([]);
    expect(host.status()[0]).toMatchObject({
      serving: 'stopped',
      owner: null,
      reason: 'an older server is still shutting down',
    });
    expect(host.status()[0]?.url).toBeUndefined();
    const failure = host.status()[0]?.startFailure;
    expect(failure === undefined ? null : localStartProblem(failure)).toBeNull();
  }, 60_000);

  test('a start attempt that throws leaves the brain needing attention with generic copy, reports it, and still rejects its caller', async () => {
    const brain = await folderBrain('notes');
    await startExternalHost(brain, { onRetireRequested: () => undefined });
    const receipt = shutdownReceiptPath(brain.lockDir);
    mkdirSync(receipt);
    const shown: (string | null)[] = [];
    const { supervisor: host, spawned } = supervisor({
      runtimeVersion: '999.0.0',
      onServingChange: () => {
        const failure = host.status()[0]?.startFailure;
        shown.push(failure === undefined ? null : localStartProblem(failure));
      },
    });
    try {
      await expect(host.startFolder(brain)).rejects.toMatchObject({ code: 'ERR_FS_EISDIR' });
    } finally {
      rmSync(receipt, { recursive: true, force: true });
    }
    expect(spawned).toEqual([]);
    const failure = host.status()[0]?.startFailure;
    expect({
      serving: host.status()[0]?.serving,
      shown: failure === undefined ? null : localStartProblem(failure),
      lastReported: shown.at(-1),
    }).toEqual({
      serving: 'stopped',
      shown: 'OpenKnowledge couldn’t start it. Open it to try again.',
      lastReported: 'OpenKnowledge couldn’t start it. Open it to try again.',
    });
  }, 60_000);

  test('a server process that cannot be launched fails only that start, promptly and logged', async () => {
    const brain = await folderBrain('notes');
    const logged: string[] = [];
    const { supervisor: host } = supervisor({
      log: (message) => logged.push(message),
      spawn: (file, args, options) =>
        spawn(file, [...args], { ...options, cwd: join(home, 'moved-away') }),
    });
    const started = Date.now();
    await expect(host.startFolder(brain)).rejects.toThrow(/could not be launched \(.*ENOENT/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', reason: 'launch failed' });
    expect(logged).toEqual(
      expect.arrayContaining([expect.stringMatching(/notes server process error: .*ENOENT/)]),
    );
  }, 30_000);

  test('every folder start gets the SQLite engine root', async () => {
    const folder = join(home, 'folder');
    mkdirSync(folder);
    const launched: { entry: string; nativeRoot: string | undefined }[] = [];
    const { supervisor: host } = supervisor({
      sqliteNativeRoot: '/App/Resources/cli/dist/sqlite-native',
      readyTimeoutMs: 200,
      spawn: (file, args, options) => {
        launched.push({
          entry: args[1] ?? '',
          nativeRoot: (options?.env as Record<string, string> | undefined)?.OK_SQLITE_NATIVE_ROOT,
        });
        return spawn(file, ['-e', 'setTimeout(() => {}, 1000)'], options);
      },
    });
    await expect(
      host.startFolder({
        kind: 'imported',
        scope: 'this-device',
        alias: 'folder',
        projectId: '00000000-0000-4000-8000-000000000001',
        directory: join(home, 'local-store'),
        databasePath: join(home, 'local-store', 'project.db'),
        contentRoot: folder,
        projectRoot: folder,
        lockDir: resolveLockDir(folder),
      }),
    ).rejects.toThrow(/did not become ready/);
    expect(launched).toEqual([
      { entry: CLI_ENTRY, nativeRoot: '/App/Resources/cli/dist/sqlite-native' },
    ]);
  }, 30_000);

  test("an agent's call stops waiting at its bound while a first import only heartbeats, and the start goes on", async () => {
    const brain = await folderBrain('notes');
    const releasePath = join(home, 'finish-import');
    const readyTimeoutMs = LOCAL_IMPORT_PROGRESS_STALE_MS / 2;
    let readsHurried = false;
    let starts = 0;
    const logged: string[] = [];
    let child: ChildProcess | undefined;
    const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
    const record = importProgressPath(
      localBrainDirectory(join(home, '.openknowledge'), brain.projectId),
    );
    mkdirSync(dirname(record), { recursive: true });
    const importStartedAt = Date.now();
    let renewing = false;
    let beats = 0;
    const { supervisor: host } = supervisor({
      readyTimeoutMs,
      log: (message) => logged.push(message),
      waitBetweenImportReads: (ms) => {
        if (renewing && child?.pid !== undefined) {
          beats += 1;
          writeFileSync(
            record,
            JSON.stringify({
              formatVersion: 1,
              pid: child.pid,
              phase: 'importing',
              done: 0,
              total: 1,
              startedAt: importStartedAt,
              updatedAt: importStartedAt + beats,
            }),
          );
        }
        return readsHurried ? immediate() : sleep(ms);
      },
      spawn: (file, args, options) => {
        const script = `
          import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
          const lockDir = ${JSON.stringify(brain.lockDir)};
          mkdirSync(lockDir, { recursive: true });
          const startedAt = Date.now();
          writeFileSync(
            ${JSON.stringify(record)},
            JSON.stringify({
              formatVersion: 1,
              pid: process.pid,
              phase: 'importing',
              done: 0,
              total: 1,
              startedAt,
              updatedAt: startedAt,
            }),
          );
          while (!existsSync(${JSON.stringify(releasePath)}))
            await new Promise((resolve) => setTimeout(resolve, 10));
          process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
          await import(${JSON.stringify(CLI_ENTRY_URL)});
        `;
        child = spawn(file, ['--input-type=module', '-e', script], options);
        return child;
      },
    });
    const local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => {
        starts++;
        const started = host.startFolder(entry);
        ask();
        return started;
      },
      log: () => undefined,
    });
    const [target] = await local.list();
    const call = () =>
      local.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: { name: 'test-agent', version: '1' },
        identity: { connectionId: 'agent' },
        signal: new AbortController().signal,
      });
    const progressPid = () => {
      try {
        return (JSON.parse(readFileSync(record, 'utf8')) as { pid?: number }).pid;
      } catch {
        return undefined;
      }
    };
    const window = new AbortController();
    const opened = host.startBrain(
      {
        target: folderTarget(brain),
      },
      window.signal,
    );
    let answered: Awaited<ReturnType<typeof call>> | undefined;
    const answering = call().then((result) => {
      answered = result;
      readsHurried = false;
    });
    const stopRenewing = () => {
      renewing = false;
    };
    void opened.then(stopRenewing, stopRenewing);
    try {
      await asked;
      await expect.poll(() => child !== undefined && progressPid() === child.pid).toBe(true);
      renewing = true;
      readsHurried = true;
      await expect.poll(() => answered, { timeout: 30_000 }).toBeDefined();
      const content = answered?.content[0];
      const error =
        answered?.isError && content?.type === 'text' ? JSON.parse(content.text).error : undefined;
      expect(error).toEqual({
        code: 'brain-unavailable',
        retryable: true,
        message: expect.stringMatching(
          /^`this-device\/notes` is still opening: its import is still running/,
        ),
      });
      expect(starts).toBe(1);
      expect(logged.filter((line) => line.includes("told an agent's call to retry"))).toHaveLength(
        1,
      );
      expect(child?.exitCode).toBeNull();
      expect(child?.signalCode).toBeNull();
      expect(host.status()[0]?.serving).toBe('starting');
      writeFileSync(releasePath, 'go');
      expect(await opened).toMatchObject({ kind: 'ready', outcome: 'started' });
      expect(await call()).not.toHaveProperty('isError', true);
    } finally {
      writeFileSync(releasePath, 'go');
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      await Promise.allSettled([opened, answering]);
      await local.close();
    }
  }, 60_000);

  test("a start whose server shows no import progress is waited on through its one extension, counted in the supervisor's reads, and then ended", async () => {
    const brain = await folderBrain('notes');
    const readyTimeoutMs = 3_000;
    let readMs = Number.NaN;
    let reads = 0;
    const children: ChildProcess[] = [];
    const { supervisor: host } = supervisor({
      startupDeadlineMs: 1_000,
      readyTimeoutMs,
      waitBetweenImportReads: (ms) => {
        readMs = ms;
        reads += 1;
        return immediate();
      },
      spawn: (file, _args, options) => {
        const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        children.push(child);
        return child;
      },
    });
    const result = await host.startBrain({
      target: folderTarget(brain),
    });
    expect(result).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exited: false },
    });
    expect(reads).toBeGreaterThanOrEqual(Math.ceil(readyTimeoutMs / readMs));
    expect(children).toHaveLength(1);
  }, 30_000);

  test('a start that times out goes from starting to its failure without reading as stopped and unflagged while its server is ended', async () => {
    const brain = await folderBrain('notes');
    const seen: string[] = [];
    const { supervisor: host } = supervisor({
      startupDeadlineMs: 1_000,
      readyTimeoutMs: 3_000,
      waitBetweenImportReads: () => immediate(),
      spawn: (file, _args, options) => spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options),
      onServingChange: () => {
        const child = host.status()[0];
        seen.push(`${child?.serving}:${child?.startFailure?.kind ?? 'none'}`);
      },
    });
    const result = await host.startBrain({
      target: folderTarget(brain),
    });
    expect(result).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exited: false },
    });
    expect(seen).toEqual(['starting:none', 'stopped:start-timeout']);
  }, 30_000);

  test('a stop that lands while a timed-out start is ending its server lets that server finish its own shutdown', async () => {
    const brain = await folderBrain('notes');
    const listening = Promise.withResolvers<void>();
    const ending = Promise.withResolvers<void>();
    let server: ChildProcess | undefined;
    let exit: Promise<unknown[]> | undefined;
    const { supervisor: host } = supervisor({
      startupDeadlineMs: 1_000,
      readyTimeoutMs: 3_000,
      waitBetweenImportReads: () => listening.promise,
      spawn: (file, _args, options) => {
        const child = spawn(
          file,
          [
            '-e',
            "process.once('SIGTERM', () => { process.stdout.write('ending\\n'); setTimeout(() => process.exit(0), 2000); }); process.stdout.write('listening\\n'); setInterval(() => {}, 1000);",
          ],
          { ...options, stdio: ['ignore', 'pipe', 'ignore'] },
        );
        let output = '';
        child.stdout?.on('data', (chunk) => {
          output += String(chunk);
          if (output.includes('listening\n')) listening.resolve();
          if (output.includes('ending\n')) ending.resolve();
        });
        exit = once(child, 'exit');
        server = child;
        return child;
      },
    });
    const started = host.startBrain({
      target: folderTarget(brain),
    });
    await ending.promise;
    expect(server?.exitCode).toBeNull();
    const stopped = host.stop(brain.lockDir);
    expect(await started).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exited: false },
    });
    await stopped;
    expect(await exit).toEqual([0, null]);
  }, 30_000);

  test("a start whose server's first import stops making progress is ended only once the supervisor's reads across the import progress record's freshness window, and the start's deadline after it, have shown nothing new", async () => {
    const brain = await folderBrain('notes');
    const record = importProgressPath(
      localBrainDirectory(join(home, '.openknowledge'), brain.projectId),
    );
    mkdirSync(dirname(record), { recursive: true });
    const startupDeadlineMs = 1_000;
    const readyTimeoutMs = 3_000;
    const startedAt = Date.now();
    const writeRecord = (pid: number, updatedAt: number) =>
      writeFileSync(
        record,
        `${JSON.stringify({ formatVersion: 1, pid, phase: 'importing', done: 0, total: 1, startedAt, updatedAt })}\n`,
      );
    let readMs = Number.NaN;
    let renewing = true;
    let waits = 0;
    let waitsSinceRenewal = 0;
    let child: ChildProcess | undefined;
    const { supervisor: host } = supervisor({
      startupDeadlineMs,
      readyTimeoutMs,
      waitBetweenImportReads: (ms) => {
        readMs = ms;
        waits += 1;
        if (waits > 2 * Math.ceil(readyTimeoutMs / ms)) renewing = false;
        if (renewing && waits % 3 === 0 && child?.pid !== undefined) {
          writeRecord(child.pid, startedAt + waits);
          waitsSinceRenewal = 0;
        } else waitsSinceRenewal += 1;
        return immediate();
      },
      spawn: (file, _args, options) => {
        child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        mkdirSync(brain.lockDir, { recursive: true });
        if (child.pid !== undefined) writeRecord(child.pid, startedAt);
        return child;
      },
    });
    const result = await host.startBrain({
      target: folderTarget(brain),
    });
    expect(result).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exited: false },
    });
    expect(waits).toBeGreaterThan(2 * Math.ceil(readyTimeoutMs / readMs));
    expect(waitsSinceRenewal).toBeGreaterThanOrEqual(
      Math.ceil(LOCAL_IMPORT_PROGRESS_STALE_MS / readMs) + Math.ceil(startupDeadlineMs / readMs),
    );
  }, 30_000);

  test('an idle folder server shuts itself down, and an open keepalive connection keeps it up', async (ctx) => {
    const brain = await folderBrain('idle-notes');
    const child = spawn(
      process.execPath,
      [
        CLI_ENTRY,
        'start',
        '--only',
        'server',
        '--no-open-browser',
        '--idle-shutdown',
        '12s',
        '--port',
        '0',
      ],
      {
        cwd: brain.projectRoot,
        env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'stable' },
        stdio: 'ignore',
      },
    );
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
      child.once('exit', (code, signal) => done({ code, signal })),
    );
    let socket: WebSocket | undefined;
    closers.push(async () => {
      socket?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    });
    let port: number | undefined;
    await expect
      .poll(
        () => {
          const lock = readServerLock(brain.lockDir);
          port = lock?.port;
          return port !== undefined && port > 0;
        },
        { timeout: 30_000, interval: 25 },
      )
      .toBe(true);
    socket = new WebSocket(`ws://127.0.0.1:${port}/collab/keepalive`);
    await Promise.race([
      new Promise<void>((resolveOpen, rejectOpen) => {
        socket?.addEventListener('open', () => resolveOpen(), { once: true });
        socket?.addEventListener('error', (event) => rejectOpen(event), { once: true });
      }),
      sleep(10_000).then(() => {
        throw new Error('Keepalive WebSocket did not open within 10s');
      }),
    ]);
    await sleep(12_800);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    const closed = once(socket, 'close', { signal: ctx.signal });
    socket.close();
    await closed;
    socket = undefined;
    const outcome = await Promise.race([exited, sleep(25_000).then(() => 'timeout' as const)]);
    expect(outcome).toEqual({ code: 0, signal: null });
    expect(readServerLock(brain.lockDir)).toBeNull();
  }, 60_000);
});

test('start wait overrides take whole positive milliseconds, treat a blank value as unset and name a malformed one', () => {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  expect(
    startWaitOverrides(
      { OK_SPAWN_STARTUP_TIMEOUT_MS: '30000', OK_SPAWN_BIND_TIMEOUT_MS: ' ' },
      warn,
    ),
  ).toEqual({ startupDeadlineMs: 30_000 });
  expect(startWaitOverrides({ OK_SPAWN_BIND_TIMEOUT_MS: '60000' }, warn)).toEqual({
    readyTimeoutMs: 60_000,
  });
  expect(warnings).toEqual([]);
  expect(
    startWaitOverrides({ OK_SPAWN_STARTUP_TIMEOUT_MS: '0', OK_SPAWN_BIND_TIMEOUT_MS: '1.5' }, warn),
  ).toEqual({});
  expect(warnings).toEqual([
    'ignoring malformed OK_SPAWN_STARTUP_TIMEOUT_MS; expected a positive integer count of milliseconds',
    'ignoring malformed OK_SPAWN_BIND_TIMEOUT_MS; expected a positive integer count of milliseconds',
  ]);
});
