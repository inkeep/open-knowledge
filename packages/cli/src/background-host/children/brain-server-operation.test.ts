import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises';
import {
  formatStartErrorMarker,
  LOCAL_IMPORT_PROGRESS_FILE,
  LOCAL_IMPORT_PROGRESS_STALE_MS,
  parseLocalImportProgress,
  type StartErrorMarker,
} from '@inkeep/openknowledge-core';
import {
  importProgressPath,
  localBrainDirectory,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  type BrainServerTarget,
  LOCATOR_VERSION_CEILING,
  SERVER_STOP_GRACE_MS,
  type StartBrainServerProgress,
  type StartBrainServerReply,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  clearBrainConversion,
  discoverLocalBrains,
  type ImportedLocalBrain,
  markBrainConverted,
  openLocalBrain,
} from '@inkeep/openknowledge-local-brain';
import {
  getMachineId,
  isProcessAlive,
  PROTOCOL_VERSION,
  RUNTIME_VERSION,
  readServerLock,
  releaseServerLock,
  resolveLockDir,
  stopProcessCommand,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  heldBrainChecks,
  heldRead,
  STAND_IN_HELPER,
} from '../../brain-checks/brain-checks.test-helper.ts';
import { STAND_IN_ENV } from '../../brain-checks/stand-in.test-helper.ts';
import { initFolderInChild } from '../../commands/init-folder.test-helper.ts';
import { createLocalBrains } from '../../mcp/brain/local-brains.ts';
import {
  type HeldProcess,
  startAnsweringHolder,
  startIdleProcess,
} from '../testing/answering-holder.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../testing/local-folder-brain.test-helper.ts';
import { createBrainServerOperation, createHolderStop } from './brain-server-operation.ts';
import { createLocalBrainDeletion } from './local-brain-deletion.ts';
import {
  type BrainServerTargetSpec,
  type BrainSupervisor,
  createBrainSupervisor,
  START_CANCELED,
  type SupervisorOptions,
} from './supervisor.ts';

const CLI_ENTRY = resolve(import.meta.dirname, '../../../dist/cli.mjs');
const SHELL = resolve(import.meta.dirname, '../../../dist/public');
const APP = { id: 1, client: 'app' } as const;
const SERVER_OPTIONS = { reactShellDistDir: SHELL, terminalAuthAvailable: false } as const;
const CLOUD_BRAIN_ID = '9d1c6f0a-2b3e-4c5d-8e7f-0a1b2c3d4e5f';
const CLOUD_BRAIN_URL = `https://cloud.example.test/projects/${CLOUD_BRAIN_ID}`;
const GATED_START = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [gate, entry, ...rest] = process.argv.slice(2);
while (!existsSync(gate)) await new Promise((done) => setTimeout(done, 20));
process.argv = [process.argv[0], entry, ...rest];
await import(pathToFileURL(entry).href);
`;
const HELD_IMPORT_RECORD_REMOVAL = `
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
const [gate, entry, ...rest] = process.argv.slice(2);
const promises = process.getBuiltinModule('fs/promises');
const remove = promises.rm;
promises.rm = async (path, options) => {
  if (basename(String(path)) === ${JSON.stringify(LOCAL_IMPORT_PROGRESS_FILE)}) {
    writeFileSync(gate + '.held', '');
    while (!existsSync(gate)) await new Promise((done) => setTimeout(done, 20));
  }
  return remove(path, options);
};
syncBuiltinESMExports();
process.argv = [process.argv[0], entry, ...rest];
await import(pathToFileURL(entry).href);
`;
const REFUSED_IMPORT_RECORD_REMOVAL = `
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
const [refused, entry, ...rest] = process.argv.slice(2);
const promises = process.getBuiltinModule('fs/promises');
const remove = promises.rm;
promises.rm = async (path, options) => {
  if (basename(String(path)) === ${JSON.stringify(LOCAL_IMPORT_PROGRESS_FILE)}) {
    writeFileSync(refused, '');
    throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
  }
  return remove(path, options);
};
syncBuiltinESMExports();
process.argv = [process.argv[0], entry, ...rest];
await import(pathToFileURL(entry).href);
`;

let home: string;
let supervisors: BrainSupervisor[];
let processes: HeldProcess[];
let closers: (() => Promise<unknown>)[];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-operation-')));
  mkdirSync(join(home, '.openknowledge'), { recursive: true });
  writeFileSync(join(home, '.openknowledge', 'machine-id'), getMachineId());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  supervisors = [];
  processes = [];
  closers = [];
});

afterEach(() => vi.unstubAllEnvs());

afterEach(async () => {
  for (const supervisor of supervisors) await supervisor.stopAll();
  for (const close of closers) await close().catch(() => undefined);
  for (const held of processes) await held.stop();
  rmSync(home, { recursive: true, force: true });
});

function childEnv(channel = 'stable') {
  return { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: channel };
}

function stateRoot() {
  return join(home, '.openknowledge');
}

function brainsRoot() {
  return join(stateRoot(), 'brains');
}

function discover() {
  return discoverLocalBrains({ stateRoot: stateRoot() });
}

function startRequest(waiterId: string, target: BrainServerTarget) {
  return { mode: 'start-or-reuse', waiterId, target, serverOptions: SERVER_OPTIONS };
}

async function folderBrain(alias: string): Promise<ImportedLocalBrain> {
  return createLocalFolderBrain(alias, { stateRoot: stateRoot(), channel: 'stable' });
}

function folderTarget(brain: ImportedLocalBrain): BrainServerTargetSpec {
  return {
    kind: 'folder',
    brainRoot: brain.projectRoot,
    lockDir: brain.lockDir,
    alias: brain.alias,
    brainId: brain.projectId,
  };
}

function folderRequestTarget(brain: ImportedLocalBrain): BrainServerTarget {
  return { kind: 'folder', folder: brain.contentRoot };
}

function initFolder(folder: string, channel = 'stable') {
  const init = initFolderInChild(folder, { env: childEnv(channel) });
  expect(init.status, init.stderr).toBe(0);
}

function newFolder(name: string) {
  const folder = join(home, name);
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  initFolder(folder);
  return folder;
}

function folderOfNotes(name: string, notes: number) {
  const folder = join(home, name);
  mkdirSync(folder);
  for (let index = 0; index < notes; index++)
    writeFileSync(
      join(folder, `note-${index}.md`),
      `# Note ${index}\n\nA line of note ${index}.\n`,
    );
  initFolder(folder);
  return folder;
}

function listedImportPath(folder: string): string {
  const entry = discover().find((brain) => brain.contentRoot === folder);
  if (entry === undefined) throw new Error('the import has no list entry');
  return importProgressPath(entry.directory);
}

function recordedImport(brainId: string): StartBrainServerProgress | null {
  const record = parseLocalImportProgress(
    readFileSync(importProgressPath(localBrainDirectory(stateRoot(), brainId)), 'utf8'),
  );
  return (
    record && { projectId: brainId, phase: record.phase, done: record.done, total: record.total }
  );
}

function expectDocumentCounts(progress: StartBrainServerProgress, documents: number) {
  if (progress.phase === 'importing' || progress.phase === 'verifying') {
    expect(progress.total).toBe(documents);
    expect(progress.done).toBeLessThanOrEqual(progress.total);
  } else expect(progress).toMatchObject({ done: 0, total: 0 });
}

async function resumingAfter<T>(server: ChildProcess, during: () => Promise<T>): Promise<T> {
  try {
    return await during();
  } finally {
    server.kill('SIGCONT');
  }
}

function fakeEveryClock(): (ms: number) => void {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'hrtime'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return (ms) => {
    vi.setSystemTime(vi.getRealSystemTime());
    vi.advanceTimersByTime(ms);
  };
}

async function importedFolder(name: string, unfinished = false): Promise<string> {
  const folder = newFolder(name);
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot: stateRoot(),
    ...(unfinished ? { checkFirstImportLater: true } : {}),
  });
  const { projectId: brainId } = brain;
  brain.close();
  return brainId;
}

function writeLock(lockDir: string, pid: number, fields: Record<string, unknown> = {}) {
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, 'server.lock'),
    JSON.stringify({
      pid,
      hostname: hostname(),
      port: 1,
      url: 'http://127.0.0.1:1',
      startedAt: new Date().toISOString(),
      worktreeRoot: lockDir,
      machineId: getMachineId(),
      kind: 'interactive',
      channel: 'stable',
      capabilities: ['http', 'ws', 'v1-brain-families'],
      runtimeVersion: RUNTIME_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      ...fields,
    }),
  );
}

function harness(
  overrides: Partial<SupervisorOptions> = {},
  observe: { readonly reachedSupervisor?: () => void } = {},
) {
  const spawned: ChildProcess[] = [];
  const supervisor = createBrainSupervisor({
    cliEntry: CLI_ENTRY,
    channel: 'stable',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    execPath: process.execPath,
    env: childEnv(),
    readyTimeoutMs: 30_000,
    home,
    authorityRegistryPath: join(home, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    spawn: (file, args, options) => {
      const child = spawn(file, [...args], options);
      spawned.push(child);
      return child;
    },
    ...overrides,
  });
  supervisors.push(supervisor);
  const helpers = heldBrainChecks({
    env: childEnv(),
    cwd: home,
    discovery: { stateRoot: stateRoot() },
  });
  closers.push(() => helpers.close());
  const { checks } = helpers;
  const operation = createBrainServerOperation({
    supervisor: {
      startBrain: (...started) => {
        observe.reachedSupervisor?.();
        return supervisor.startBrain(...started);
      },
      heldOff: (brainId) => supervisor.heldOff(brainId),
    },
    lookup: (brainId, signal) => checks.lookup(brainId, signal),
    checkFolder: (brainId, signal) => checks.folder(brainId, signal),
    place: (folder, signal) => checks.place(folder, signal),
  });
  let waits = 0;
  const start = (target: BrainServerTarget, extra: Record<string, unknown> = {}) =>
    operation.start({ ...startRequest(`window-${++waits}`, target), ...extra }, APP);
  return { supervisor, operation, start, spawned, checks };
}

function gatedServerStart(gate: string) {
  const script = join(home, 'gated-start.mjs');
  writeFileSync(script, GATED_START);
  const spawned: ChildProcess[] = [];
  const start: NonNullable<SupervisorOptions['spawn']> = (file, args, options) => {
    const child = spawn(file, [script, gate, ...args.slice(1)], options);
    spawned.push(child);
    return child;
  };
  return { start, spawned };
}

function heldImportRecordRemoval(gate: string) {
  const script = join(home, 'held-import-record-removal.mjs');
  writeFileSync(script, HELD_IMPORT_RECORD_REMOVAL);
  const spawned: ChildProcess[] = [];
  const start: NonNullable<SupervisorOptions['spawn']> = (file, args, options) => {
    const child = spawn(file, [script, gate, ...args.slice(1)], options);
    spawned.push(child);
    return child;
  };
  return { start, spawned };
}

function refusedImportRecordRemoval(refused: string) {
  const script = join(home, 'refused-import-record-removal.mjs');
  writeFileSync(script, REFUSED_IMPORT_RECORD_REMOVAL);
  const spawned: ChildProcess[] = [];
  const start: NonNullable<SupervisorOptions['spawn']> = (file, args, options) => {
    const child = spawn(file, [script, refused, ...args.slice(1)], options);
    spawned.push(child);
    return child;
  };
  return { start, spawned };
}

function readyServer(reply: StartBrainServerReply) {
  if (reply.kind !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(reply)}`);
  return reply.server;
}

async function reportedBrainId(apiOrigin: string): Promise<string> {
  const config = (await (await fetch(`${apiOrigin}/v1/brains/local/bootstrap`)).json()) as {
    projectId?: unknown;
  };
  if (typeof config.projectId !== 'string')
    throw new Error(`the server reported no project id: ${JSON.stringify(config)}`);
  return config.projectId;
}

describe('the start-brain-server operation', () => {
  test('a start by id answers stopping while a delete is still locating the brain', async () => {
    const brain = await folderBrain('notes');
    renameSync(brain.contentRoot, `${brain.contentRoot}-moved`);
    const { supervisor, start, checks } = harness();
    const found = await checks.lookup(brain.projectId, new AbortController().signal);
    expect(found).toMatchObject({
      kind: 'answered',
      value: { kind: 'imported', projectId: brain.projectId },
    });
    const locating = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const deletion = createLocalBrainDeletion({
      stateRoot: stateRoot(),
      supervisor,
      lookup: async (id) => {
        locating.resolve(id);
        await resume.promise;
        return found;
      },
      place: checks.place,
      checkFolder: checks.folder,
      holdChecksDuring: checks.holdChecksDuring,
      forgetSettings: async () => ({ kind: 'unchanged' }),
      listChanged: () => {},
      logger: { info: () => {}, warn: () => {} },
    });
    const deleting = deletion.delete({ brainId: brain.projectId, moveFolderToTrash: false }, null);
    try {
      expect(await locating.promise).toBe(brain.projectId);
      expect(await start({ kind: 'id', projectId: brain.projectId })).toMatchObject({
        kind: 'failed',
        failure: { kind: 'older-server-stopping' },
      });
    } finally {
      resume.resolve();
      await deleting;
    }
    expect(await deleting).toEqual({
      kind: 'deleted',
      folder: { path: brain.contentRoot, outcome: 'already_gone' },
    });
  });

  test("a delete removes a brain's store only once a brain check of this process still being answered has answered", async () => {
    const brain = await folderBrain('notes');
    const read = await heldRead(home);
    closers.push(() => read.close());
    const answerAwaited = Promise.withResolvers<void>();
    const pool = heldBrainChecks({
      env: {
        ...childEnv(),
        [STAND_IN_ENV.name]: brain.projectId,
        [STAND_IN_ENV.kind]: 'folder',
        [STAND_IN_ENV.hold]: read.path,
      },
      cwd: home,
      helper: STAND_IN_HELPER,
      discovery: { stateRoot: stateRoot() },
      bound: () => {
        answerAwaited.resolve();
        return new Promise<void>(() => undefined);
      },
    });
    closers.push(() => pool.close());
    const { supervisor, checks } = harness();
    const deletion = createLocalBrainDeletion({
      stateRoot: stateRoot(),
      supervisor,
      lookup: checks.lookup,
      place: checks.place,
      checkFolder: checks.folder,
      holdChecksDuring: pool.checks.holdChecksDuring,
      forgetSettings: async () => ({ kind: 'unchanged' }),
      listChanged: () => {},
      logger: { info: () => {}, warn: () => {} },
    });
    const checking = pool.checks
      .folder(brain.projectId, new AbortController().signal)
      .then((outcome) => ({ outcome, storeKept: existsSync(brain.directory) }));
    const engaged = await read.engaged();
    closers.push(async () => engaged.release());

    const deleting = deletion.delete({ brainId: brain.projectId, moveFolderToTrash: false }, null);
    await Promise.race([answerAwaited.promise, deleting]);
    engaged.release();

    expect(await checking, 'the store was still there when the check answered').toMatchObject({
      outcome: { kind: 'answered', value: { kind: 'present' } },
      storeKept: true,
    });
    expect(await deleting).toEqual({
      kind: 'deleted',
      folder: { path: brain.contentRoot, outcome: 'kept' },
    });
    expect(existsSync(brain.directory)).toBe(false);
  });

  test('a folder never served before opens through a linked path while an agent starts it, as one server', async () => {
    const id = await importedFolder('notes');
    const folder = join(home, 'notes');
    const link = join(home, 'link-to-notes');
    symlinkSync(folder, link);
    const { supervisor, start, spawned } = harness();
    const [agentUrl, reply] = await Promise.all([
      supervisor.startFolder({
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: id,
        directory: localBrainDirectory(stateRoot(), id),
        databasePath: join(localBrainDirectory(stateRoot(), id), 'project.sqlite'),
        contentRoot: folder,
        projectRoot: folder,
        lockDir: resolveLockDir(folder),
      }),
      start({ kind: 'folder', folder: link }),
    ]);
    const server = readyServer(reply);
    expect(reply).toMatchObject({ kind: 'ready', storage: 'folder', outcome: 'started', folder });
    expect(spawned).toHaveLength(1);
    expect(agentUrl).toBe(server.apiOrigin);
    expect(server.pid).toBe(readServerLock(resolveLockDir(folder))?.pid);
    expect(server.collabUrl).toBe(`${server.apiOrigin.replace(/^http/, 'ws')}/collab`);
    expect((await fetch(`${server.apiOrigin}/v1/brains/local/bootstrap`)).status).toBe(200);
  }, 90_000);

  test("a folder whose brain database is gone answers project-database-missing from the server's own output", async () => {
    const folder = newFolder('notes');
    const target = { kind: 'folder', folder } as const;
    const { start, supervisor, operation, spawned } = harness();
    readyServer(await start(target));
    const locator = join(resolveLockDir(folder), 'brain.json');
    await expect.poll(() => existsSync(locator), { timeout: 30_000 }).toBe(true);
    const { projectId: brainId } = JSON.parse(readFileSync(locator, 'utf8')) as {
      projectId: string;
    };
    await supervisor.stop(resolveLockDir(folder));
    const databasePath = join(home, '.openknowledge', 'brains', brainId, 'project.sqlite');
    rmSync(databasePath);
    expect(await start(target)).toEqual({
      kind: 'failed',
      failure: {
        kind: 'project-database-missing',
        databasePath,
        message: expect.stringContaining(databasePath),
      },
    });
    for (let index = 0; index < 2000; index++)
      writeFileSync(join(folder, `page-${index}.md`), '# A page to import again\n');
    const frames: StartBrainServerProgress[] = [];
    const reimported = await operation.start(
      { ...startRequest('again', target), mode: 'reimport' },
      APP,
      (frame) => frames.push(frame),
    );
    if (reimported.kind !== 'ready') throw new Error(JSON.stringify(reimported));
    expect(reimported.projectId).toBe(await reportedBrainId(reimported.server.apiOrigin));
    expect(reimported.projectId).not.toBe(brainId);
    expect(spawned.at(-1)?.spawnargs.some((arg) => arg.startsWith('--import-attempt-file='))).toBe(
      true,
    );
    expect(
      supervisor.status().find((entry) => entry.lockDir === reimported.lockDir)?.projectId,
    ).toBe(reimported.projectId);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame.projectId).toBe(reimported.projectId);
  }, 90_000);

  test('a brain that is gone or cannot open is answered before any server starts', async () => {
    let launches = 0;
    const { start } = harness({
      spawn: (file, args, options) => {
        launches++;
        return spawn(file, [...args], options);
      },
    });
    expect(await start({ kind: 'folder', folder: join(home, 'moved-away') })).toMatchObject({
      kind: 'failed',
      failure: { kind: 'project-not-found' },
    });
    expect(launches).toBe(0);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a folder this user cannot read is refused with the reason, not reported missing',
    async () => {
      const { start } = harness();
      const locked = join(home, 'locked');
      mkdirSync(join(locked, 'notes'), { recursive: true });
      chmodSync(locked, 0o000);
      try {
        expect(await start({ kind: 'folder', folder: join(locked, 'notes') })).toMatchObject({
          kind: 'failed',
          failure: { kind: 'project-open-refused', message: expect.stringContaining('EACCES') },
        });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  test.each<StartErrorMarker>([
    { kind: 'project-folder-copy', message: 'This folder is a copy of another project.' },
    { kind: 'project-open-elsewhere', message: 'This project is open from another folder.' },
    { kind: 'project-open-refused', message: 'The project metadata is not safe to open.' },
  ])(
    'a start whose server reports $kind answers that failure, and repeats never pause the brain',
    async (marker) => {
      const brain = await folderBrain('notes');
      const notes = folderRequestTarget(brain);
      let launches = 0;
      const { start, supervisor } = harness({
        spawn: (file, _args, options) => {
          launches++;
          return spawn(
            file,
            [
              '-e',
              `process.stderr.write(${JSON.stringify(formatStartErrorMarker(marker))}); process.exit(1)`,
            ],
            options,
          );
        },
      });
      for (let attempt = 0; attempt < 4; attempt++)
        expect(await start(notes)).toEqual({ kind: 'failed', failure: marker });
      expect(launches).toBe(4);
      expect(supervisor.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    },
    60_000,
  );

  test("the window's start options reach the server's command line and environment", async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    const launches: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const { start } = harness({
      readyTimeoutMs: 200,
      spawn: (file, args, options) => {
        launches.push({ args, env: options?.env });
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
    });
    const reply = await start(
      { kind: 'folder', folder, initialName: '-Q4: 計画' },
      {
        mode: 'reimport',
        serverOptions: {
          reactShellDistDir: SHELL,
          terminalAuthAvailable: true,
          devPageOrigin: 'http://localhost:5173',
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        },
      },
    );
    expect(reply).toMatchObject({ kind: 'failed', failure: { kind: 'start-timeout' } });
    expect(launches[0]?.args.slice(4)).toEqual([
      expect.stringMatching(/^--import-attempt-file=/),
      '--initial-name="-Q4: 計画"',
      '--react-shell-dist-dir',
      SHELL,
      '--terminal-auth',
      '--dev-page-origin',
      'http://localhost:5173',
      '--reimport',
      `--served-folder=${folder}`,
    ]);
    expect(launches[0]?.env?.OK_STARTUP_TRACEPARENT).toBe(
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    );
  }, 30_000);

  test('a cancel stops a start in flight, and the start answers canceled', async () => {
    const brain = await folderBrain('notes');
    const notes = folderRequestTarget(brain);
    const children: ChildProcess[] = [];
    const { start, operation, supervisor } = harness({
      spawn: (file, _args, options) => {
        const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options);
        children.push(child);
        return child;
      },
    });
    expect(await operation.cancel({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'not-waiting' });
    const pending = start(notes, { waiterId: 'window-a' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    expect(await operation.cancel({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'canceling' });
    expect(await pending).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    const [child] = children;
    if (child === undefined) throw new Error('The start spawned no server');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    await expect
      .poll(() => supervisor.status()[0], { timeout: 10_000 })
      .toMatchObject({ serving: 'stopped', owner: null, startFailure: { kind: 'canceled' } });
  }, 30_000);

  test("a window's cancel leaves an agent waiting on the same start, and the start finishes for it", async () => {
    const brain = await folderBrain('notes');
    const notes = folderRequestTarget(brain);
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    const { start, operation, supervisor } = harness({ spawn: gated.start });
    const window = start(notes, { waiterId: 'window-a' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    const agent = supervisor.startFolder(brain);
    expect(await operation.cancel({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'canceling' });
    expect(await window).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    writeFileSync(gate, '');
    const url = await agent;
    expect(gated.spawned).toHaveLength(1);
    expect(readServerLock(brain.lockDir)?.pid).toBe(gated.spawned[0]?.pid);
    expect((await fetch(`${url}/v1/brains/local/bootstrap`)).status).toBe(200);
  }, 60_000);

  test('an agent that asks while a canceled start is still stopping gets a new start, not the cancel', async () => {
    const brain = await folderBrain('notes');
    const notes = folderRequestTarget(brain);
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    const { start, operation, supervisor } = harness({ spawn: gated.start });
    const window = start(notes, { waiterId: 'window-a' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    expect(await operation.cancel({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'canceling' });
    expect(await window).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    const agent = supervisor.startFolder(brain);
    const [canceled] = gated.spawned;
    if (canceled === undefined) throw new Error('The canceled start spawned no server');
    if (canceled.exitCode === null && canceled.signalCode === null) await once(canceled, 'exit');
    writeFileSync(gate, '');
    const url = await agent;
    expect(gated.spawned).toHaveLength(2);
    expect(readServerLock(brain.lockDir)?.pid).toBe(gated.spawned[1]?.pid);
    expect((await fetch(`${url}/v1/brains/local/bootstrap`)).status).toBe(200);
  }, 60_000);

  test("another channel's server is refused, and is stopped only for the holder the person agreed to stop", async () => {
    const folder = newFolder('shared');
    initFolder(folder, 'beta');
    const lockDir = resolveLockDir(folder);
    const holderChild = spawn(process.execPath, [CLI_ENTRY, 'start'], {
      cwd: folder,
      env: childEnv('beta'),
      stdio: 'ignore',
    });
    const holder: HeldProcess = {
      child: holderChild,
      pid: holderChild.pid ?? 0,
      stop: async () => {
        if (holderChild.exitCode !== null || holderChild.signalCode !== null) return;
        const exited = new Promise((done) => holderChild.once('exit', done));
        holderChild.kill('SIGTERM');
        await exited;
      },
    };
    processes.push(holder);
    await expect
      .poll(() => readServerLock(lockDir)?.url !== undefined && readServerLock(lockDir)?.pid, {
        timeout: 60_000,
      })
      .toBe(holder.pid);
    const { start } = harness();
    const target = { kind: 'folder', folder } as const;
    expect(await start(target)).toMatchObject({
      kind: 'failed',
      failure: {
        kind: 'other-channel-holder',
        holderPid: holder.pid,
        holderChannel: 'beta',
        selfChannel: 'stable',
      },
    });
    expect(
      await start(target, { mode: 'stop-holder', holder: { pid: holder.pid, channel: 'dev' } }),
    ).toMatchObject({
      kind: 'failed',
      failure: { kind: 'holder-changed' },
    });
    expect(holderChild.exitCode).toBeNull();
    const reply = await start(target, {
      mode: 'stop-holder',
      holder: { pid: holder.pid, channel: 'beta' },
    });
    expect(reply).toMatchObject({ kind: 'ready', outcome: 'started' });
    expect(readyServer(reply)).toMatchObject({ channel: 'stable' });
    await expect
      .poll(() => holderChild.exitCode !== null || holderChild.signalCode !== null, {
        timeout: 30_000,
      })
      .toBe(true);
  }, 180_000);

  test('a server of another version is retired and replaced for a window', async () => {
    const brain = await folderBrain('notes');
    let older: Awaited<ReturnType<typeof startFolderBrainHost>> | undefined;
    older = await startFolderBrainHost(brain, {
      stateRoot: stateRoot(),
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      onRetireRequested: () => void older?.close().finally(() => releaseServerLock(brain.lockDir)),
    });
    closers.push(async () => {
      try {
        await older?.close();
      } finally {
        releaseServerLock(brain.lockDir);
      }
    });
    const { start, spawned } = harness({ runtimeVersion: '999.0.0' });
    const reply = await start(folderRequestTarget(brain));
    expect(reply).toMatchObject({ kind: 'ready', outcome: 'replaced' });
    expect(readyServer(reply).pid).not.toBe(process.pid);
    expect(spawned).toHaveLength(1);
  }, 60_000);

  test('restart replaces the running server with a new one', async () => {
    const brain = await folderBrain('notes');
    const notes = folderRequestTarget(brain);
    const { start } = harness();
    const first = readyServer(await start(notes));
    const second = await start(notes, { mode: 'restart' });
    expect(second).toMatchObject({
      kind: 'ready',
      outcome: 'started',
      storage: 'folder',
      projectId: brain.projectId,
    });
    expect(readyServer(second).pid).not.toBe(first.pid);
    await expect.poll(() => isProcessAlive(first.pid), { timeout: 30_000 }).toBe(false);
  }, 90_000);

  test('a lock held by a live process that does not serve is refused to a window and reported retryable to an agent', async () => {
    const brain = await folderBrain('notes');
    const idle = startIdleProcess();
    processes.push(idle);
    writeLock(brain.lockDir, idle.pid);
    const { start, supervisor } = harness();
    expect(await start(folderRequestTarget(brain))).toMatchObject({
      kind: 'failed',
      failure: { kind: 'stale-lock-holder', holderPid: idle.pid, holderChannel: 'stable' },
    });
    await expect(supervisor.startFolder(brain)).rejects.toThrow(
      `held by pid ${idle.pid}, which did not answer on port 1; if it is stuck, end it and retry. Before ending process ${idle.pid} yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(idle.pid)}\`.`,
    );
    const local = createLocalBrains({
      discover: () => [brain],
      startFolder: (entry) => supervisor.startFolder(entry),
      keepalive: false,
      log: () => undefined,
    });
    closers.push(() => local.close());
    const [target] = await local.list();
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
      retryable: true,
    });
    expect(idle.child.exitCode).toBeNull();
    expect(idle.child.signalCode).toBeNull();
  }, 60_000);

  test('a window that meets a draining server which outlasts the wait is told the older server is still stopping, and nothing is spawned', async () => {
    const brain = await folderBrain('notes');
    const idle = startIdleProcess();
    processes.push(idle);
    writeLock(brain.lockDir, idle.pid, { draining: true });
    let clock = Date.now();
    const { start, spawned } = harness({
      now: () => {
        clock += SERVER_STOP_GRACE_MS;
        return clock;
      },
    });
    expect(await start(folderRequestTarget(brain))).toMatchObject({
      kind: 'failed',
      failure: { kind: 'older-server-stopping', holderPid: idle.pid },
    });
    expect(spawned).toEqual([]);
    expect(idle.child.exitCode).toBeNull();
  }, 60_000);

  test("a restart whose window canceled while it waited behind another start leaves that start's server serving", async () => {
    const brain = await folderBrain('notes');
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    const { supervisor } = harness({ spawn: gated.start });
    const agent = supervisor.startFolder(brain);
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    const window = new AbortController();
    const restart = supervisor.startBrain(
      { target: folderTarget(brain), restart: true },
      window.signal,
    );
    window.abort(START_CANCELED);
    expect(await restart).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    writeFileSync(gate, '');
    const url = await agent;
    expect(await supervisor.startFolder(brain)).toBe(url);
    expect(gated.spawned).toHaveLength(1);
    expect(readServerLock(brain.lockDir)?.pid).toBe(gated.spawned[0]?.pid);
    expect((await fetch(`${url}/v1/brains/local/bootstrap`)).status).toBe(200);
  }, 60_000);

  test("a stop that lands while a window's start waits for its server is answered as a stop, not as the window's cancel", async () => {
    const brain = await folderBrain('notes');
    const { start, supervisor } = harness({
      spawn: (file, _args, options) => spawn(file, ['-e', 'setInterval(() => {}, 1000)'], options),
    });
    const pending = start(folderRequestTarget(brain));
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    await supervisor.stop(brain.lockDir);
    expect(await pending).toMatchObject({
      kind: 'failed',
      failure: { kind: 'older-server-stopping' },
    });
  }, 30_000);

  test('a start that meets a stop while it checks a running server is refused and stays stopped', async () => {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    processes.push(holder);
    writeLock(brain.lockDir, holder.pid, {
      port: Number(new URL(holder.url).port),
      url: holder.url,
    });
    const { supervisor } = harness();
    const started = supervisor.startBrain({ target: folderTarget(brain) });
    const stopped = supervisor.stop(brain.lockDir);
    expect(await started).toMatchObject({
      kind: 'failed',
      failure: { kind: 'older-server-stopping' },
    });
    expect(await stopped).toEqual({ kind: 'not-running' });
    expect(supervisor.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
  }, 30_000);

  test('an agent and a window are handed the loopback origin when the lock names a host that is not loopback', async () => {
    const brain = await folderBrain('notes');
    const holder = await startAnsweringHolder();
    processes.push(holder);
    const port = Number(new URL(holder.url).port);
    writeLock(brain.lockDir, holder.pid, { port, url: `http://0.0.0.0:${port}` });
    const { supervisor, start } = harness();
    expect(await supervisor.startFolder(brain)).toBe(holder.url);
    expect(readyServer(await start(folderRequestTarget(brain)))).toMatchObject({
      url: null,
      apiOrigin: holder.url,
    });
  }, 30_000);

  test('a launch that throws is answered as a spawn error and logged with its cause, and a start queued behind it runs its own start', async () => {
    const brain = await folderBrain('notes');
    let launches = 0;
    const logged: string[] = [];
    const { supervisor } = harness({
      log: (message) => logged.push(message),
      spawn: (file, _args, options) => {
        launches++;
        if (launches === 1) throw Object.assign(new Error('spawn ENOTDIR'), { code: 'ENOTDIR' });
        return spawn(file, ['-e', 'process.exit(1)'], options);
      },
    });
    const first = supervisor.startBrain({ target: folderTarget(brain) });
    const queued = supervisor.startBrain({ target: folderTarget(brain), restart: true });
    expect(await first).toMatchObject({
      kind: 'failed',
      failure: { kind: 'spawn-error', code: 'ENOTDIR' },
    });
    expect(logged).toEqual(
      expect.arrayContaining([expect.stringMatching(/notes server process error: spawn ENOTDIR/)]),
    );
    expect(await queued).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exitCode: 1 },
    });
    expect(launches).toBe(2);
  }, 30_000);

  test("a cancel ends only the wait it names and a closed connection only its own waits, and closing the start's only wait does not stop the start for the waits that join it", async () => {
    const brain = await folderBrain('notes');
    const notes = folderRequestTarget(brain);
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    const { operation, supervisor } = harness({ spawn: gated.start });
    const main = { id: 1, client: 'app' } as const;
    const closing = operation.start(startRequest('window-c', notes), { id: 2, client: 'app' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    const staying = operation.start(startRequest('window-a', notes), main);
    const leaving = operation.start(startRequest('window-b', notes), main);
    operation.connectionClosed({ id: 2 });
    expect(await operation.cancel({ waiterId: 'window-b' }, main)).toEqual({ kind: 'canceling' });
    expect(await closing).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    expect(await leaving).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    writeFileSync(gate, '');
    expect(readyServer(await staying).pid).toBe(readServerLock(brain.lockDir)?.pid);
    expect(gated.spawned).toHaveLength(1);
  }, 60_000);

  test("a folder a window starts is named the way the folder's brain name is claimed", async () => {
    const folder = join(home, 'My Notes');
    mkdirSync(folder);
    const { start, supervisor } = harness({
      spawn: (file, _args, options) => spawn(file, ['-e', 'process.exit(1)'], options),
    });
    expect(await start({ kind: 'folder', folder })).toMatchObject({ kind: 'failed' });
    expect(supervisor.status()[0]?.alias).toBe('My-Notes');
  }, 30_000);

  test('a brain opened by its id starts its folder, an unknown id is not found, and one whose record cannot be read is refused with the reason', async () => {
    const brain = await folderBrain('notes');
    const unreadableId = randomUUID();
    mkdirSync(join(brainsRoot(), unreadableId), { recursive: true });
    writeFileSync(
      join(brainsRoot(), unreadableId, 'project.sqlite'),
      'this is not a database file at all, sorry',
    );
    const { start, spawned } = harness();
    expect(
      await start({ kind: 'id', projectId: '6f1c2a9e-3b7d-4c5e-9a1f-2d3e4f5a6b7c' }),
    ).toMatchObject({ kind: 'failed', failure: { kind: 'project-not-found' } });
    expect(await start({ kind: 'id', projectId: unreadableId })).toMatchObject({
      kind: 'failed',
      failure: { kind: 'project-open-refused', message: expect.stringContaining('not a database') },
    });
    expect(spawned).toHaveLength(0);
    const reply = await start({ kind: 'id', projectId: brain.projectId });
    expect(reply).toMatchObject({
      kind: 'ready',
      outcome: 'started',
      storage: 'folder',
      folder: brain.contentRoot,
      projectId: brain.projectId,
    });
    expect((await fetch(`${readyServer(reply).apiOrigin}/v1/brains/local/bootstrap`)).status).toBe(
      200,
    );
  }, 60_000);

  test("a folder brain opened by its id reuses the folder's running server and answers with the folder", async () => {
    const folder = newFolder('docs');
    const { start, spawned, supervisor } = harness();
    const first = readyServer(await start({ kind: 'folder', folder }));
    const brainId = await reportedBrainId(first.apiOrigin);
    await expect
      .poll(
        () => discover().some((entry) => entry.kind === 'imported' && entry.projectId === brainId),
        { timeout: 30_000 },
      )
      .toBe(true);
    const reply = await start({ kind: 'id', projectId: brainId });
    expect(reply).toMatchObject({
      kind: 'ready',
      outcome: 'reused',
      storage: 'folder',
      folder,
      projectId: brainId,
    });
    expect(readyServer(reply).pid).toBe(first.pid);
    expect(spawned).toHaveLength(1);
    const fresh = harness();
    const reused = await fresh.start({ kind: 'folder', folder });
    expect(reused).toMatchObject({ kind: 'ready', projectId: brainId, outcome: 'reused' });
    expect(fresh.spawned).toHaveLength(0);
    await supervisor.stop(resolveLockDir(folder));
    const cold = harness();
    const restarted = await cold.start({ kind: 'folder', folder });
    expect(restarted).toMatchObject({ kind: 'ready', outcome: 'started', projectId: brainId });
    expect(cold.spawned).toHaveLength(1);
    expect(cold.spawned[0]?.spawnargs.some((arg) => arg.startsWith('--import-attempt-file='))).toBe(
      false,
    );
  }, 90_000);

  test("a folder moved to the Cloud answers with the Cloud brain from its server's own refusal on every open without pausing the brain, and is listed as ready and opens again once the move is undone", async () => {
    const folder = newFolder('docs');
    const target = { kind: 'folder', folder } as const;
    const { start, supervisor } = harness();
    readyServer(await start(target));
    const locator = join(resolveLockDir(folder), 'brain.json');
    await expect.poll(() => existsSync(locator), { timeout: 30_000 }).toBe(true);
    await supervisor.stop(resolveLockDir(folder));
    await markBrainConverted(folder, {
      stateRoot: stateRoot(),
      projectUrl: CLOUD_BRAIN_URL,
      cloudProjectId: CLOUD_BRAIN_ID,
      attemptId: 'attempt-1',
    });
    for (let open = 0; open < 3; open++)
      expect(await start(target)).toEqual({
        kind: 'failed',
        failure: {
          kind: 'project-converted',
          message: expect.stringContaining(CLOUD_BRAIN_URL),
          conversion: { state: 'converted', projectUrl: CLOUD_BRAIN_URL },
        },
      });
    await clearBrainConversion(folder, { stateRoot: stateRoot() });
    expect(supervisor.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
    expect(await start(target)).toMatchObject({ kind: 'ready', storage: 'folder', folder });
  }, 120_000);

  test('a folder brain whose first import did not finish and that has no name yet starts by its id, finishes importing, and is the server its folder opens', async () => {
    const brainId = await importedFolder('handbook', true);
    const folder = join(home, 'handbook');
    const { start, spawned } = harness();
    const reply = await start({ kind: 'id', projectId: brainId });
    expect(reply).toMatchObject({
      kind: 'ready',
      outcome: 'started',
      storage: 'folder',
      folder,
      projectId: brainId,
    });
    const server = readyServer(reply);
    expect(await reportedBrainId(server.apiOrigin)).toBe(brainId);
    await expect
      .poll(() => existsSync(join(resolveLockDir(folder), 'brain.json')), { timeout: 30_000 })
      .toBe(true);
    expect(readyServer(await start({ kind: 'folder', folder })).pid).toBe(server.pid);
    expect(spawned).toHaveLength(1);
  }, 90_000);

  test("by its id, a brain whose recorded folder is gone, holds a plain folder, or holds another brain is answered with that folder, and nothing is opened or imported under the brain's id", async () => {
    const brainId = await importedFolder('travel');
    const folder = join(home, 'travel');
    const { start, supervisor, spawned } = harness();
    renameSync(folder, join(home, 'travel-moved'));
    expect(await start({ kind: 'id', projectId: brainId })).toEqual({
      kind: 'failed',
      failure: { kind: 'project-folder-missing', message: expect.any(String), folder },
    });
    expect(await start({ kind: 'folder', folder })).toMatchObject({
      kind: 'failed',
      failure: { kind: 'project-not-found' },
    });

    mkdirSync(folder);
    writeFileSync(join(folder, 'other.md'), '# Other\n');
    const changed = {
      kind: 'failed',
      failure: { kind: 'project-folder-changed', message: expect.any(String), folder },
    };
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(changed);
    expect(readdirSync(folder)).toEqual(['other.md']);
    expect(spawned).toHaveLength(0);

    rmSync(folder, { recursive: true });
    newFolder('travel');
    const other = readyServer(await start({ kind: 'folder', folder }));
    const otherId = await reportedBrainId(other.apiOrigin);
    expect(otherId).not.toBe(brainId);
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(changed);
    expect(spawned).toHaveLength(1);
    expect(supervisor.status()).toEqual([
      expect.objectContaining({ lockDir: resolveLockDir(folder), serving: 'running' }),
    ]);
    expect(supervisor.status().map((child) => child.projectId)).not.toContain(brainId);
    expect(await reportedBrainId(other.apiOrigin)).toBe(otherId);
  }, 120_000);

  test("by its id, a folder brain moved to the Cloud answers with the Cloud brain, from its server's own refusal while its folder is there and from the move's record once the folder is deleted, a plain folder takes its path or its marker cannot be read, and a brain moved to the Cloud from another brain's old folder is not taken for that brain", async () => {
    const brainId = await importedFolder('atlas');
    const folder = join(home, 'atlas');
    await markBrainConverted(folder, {
      stateRoot: stateRoot(),
      projectUrl: CLOUD_BRAIN_URL,
      cloudProjectId: CLOUD_BRAIN_ID,
      attemptId: 'attempt-1',
    });
    const { start, spawned } = harness();
    const converted = {
      kind: 'failed',
      failure: {
        kind: 'project-converted',
        message: expect.any(String),
        conversion: { state: 'converted', projectUrl: CLOUD_BRAIN_URL },
      },
    };
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(converted);
    expect(spawned).toHaveLength(1);
    const replacement = join(home, 'plain');
    mkdirSync(replacement);
    rmSync(folder, { recursive: true });
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(converted);
    renameSync(replacement, folder);
    writeFileSync(join(folder, 'other.md'), '# Other\n');
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(converted);
    mkdirSync(resolveLockDir(folder), { recursive: true });
    writeFileSync(join(resolveLockDir(folder), 'brain.json'), '{');
    expect(await start({ kind: 'id', projectId: brainId })).toEqual(converted);

    const leftId = await importedFolder('notes');
    const left = join(home, 'notes');
    renameSync(left, join(home, 'notes-moved'));
    await importedFolder('notes');
    const otherCloudBrainId = randomUUID();
    await markBrainConverted(left, {
      stateRoot: stateRoot(),
      projectUrl: `https://cloud.example.test/projects/${otherCloudBrainId}`,
      cloudProjectId: otherCloudBrainId,
      attemptId: 'attempt-2',
    });
    expect(await start({ kind: 'id', projectId: leftId })).toEqual({
      kind: 'failed',
      failure: { kind: 'project-folder-changed', message: expect.any(String), folder: left },
    });
    expect(spawned).toHaveLength(1);
  }, 90_000);

  test('by its id, a brain whose folder holds a brain marker from a newer release is refused with that reason before any server starts, and nothing is counted against the folder', async () => {
    const brainId = await importedFolder('wiki');
    const locator = join(resolveLockDir(join(home, 'wiki')), 'brain.json');
    const { generation } = JSON.parse(readFileSync(locator, 'utf8')) as { generation: unknown };
    writeFileSync(
      locator,
      JSON.stringify({
        formatVersion: LOCATOR_VERSION_CEILING + 1,
        projectId: brainId,
        generation,
      }),
    );
    const { start, supervisor, spawned } = harness();
    expect(await start({ kind: 'id', projectId: brainId })).toEqual({
      kind: 'failed',
      failure: {
        kind: 'project-open-refused',
        message: expect.stringContaining('newer OpenKnowledge version'),
      },
    });
    expect(spawned).toHaveLength(0);
    expect(supervisor.status()).toEqual([]);
  }, 90_000);

  test('a window that leaves a start leaves it running, and the start finishes for the window that opens the brain again', async () => {
    const folder = newFolder('notes');
    const target = { kind: 'folder', folder } as const;
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    const { start, operation, supervisor } = harness({ spawn: gated.start });
    expect(await operation.leave({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'not-waiting' });
    const first = start(target, { waiterId: 'window-a' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    expect(await operation.leave({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'left' });
    expect(await first).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    const second = start(target, { waiterId: 'window-b' });
    writeFileSync(gate, '');
    const server = readyServer(await second);
    expect(gated.spawned).toHaveLength(1);
    expect(server.pid).toBe(gated.spawned[0]?.pid);
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    "a window that joins a start while its first import is paused hears that import's latest snapshot at once, each window hears the import on its own, and a window whose connection closed hears no more",
    async () => {
      const notes = 2000;
      const folder = folderOfNotes('notes', notes);
      const target = { kind: 'folder', folder } as const;
      const { operation, spawned } = harness();
      const heard = {
        a: [] as StartBrainServerProgress[],
        b: [] as StartBrainServerProgress[],
      };
      let pausedServer: ChildProcess | undefined;
      const first = operation.start(
        startRequest('window-a', target),
        { id: 1, client: 'app' },
        (progress) => {
          heard.a.push(progress);
          if (pausedServer !== undefined || progress.phase !== 'importing') return;
          pausedServer = spawned[0];
          pausedServer?.kill('SIGSTOP');
        },
      );
      await expect
        .poll(() => heard.a.map(({ phase }) => phase), {
          timeout: 60_000,
          message: "window A hears the first import's importing phase",
        })
        .toContain('importing');
      const server = pausedServer;
      if (server === undefined) throw new Error('the start spawned no server');
      const { second, heardByA, attemptFile, id } = await resumingAfter(server, async () => {
        const attemptFile = server.spawnargs
          .find((arg) => arg.startsWith('--import-attempt-file='))
          ?.slice('--import-attempt-file='.length);
        if (attemptFile === undefined) throw new Error('no identity file on the launched attempt');
        const id = readFileSync(attemptFile, 'utf8');
        const paused = recordedImport(id);
        expect(existsSync(join(resolveLockDir(folder), LOCAL_IMPORT_PROGRESS_FILE))).toBe(false);
        expect(paused).toMatchObject({ phase: 'importing' });
        expect(paused?.done).toBeLessThan(notes);
        await expect.poll(() => heard.a.at(-1)).toEqual(paused);
        const second = operation.start(
          startRequest('window-b', target),
          { id: 2, client: 'app' },
          (progress) => heard.b.push(progress),
        );
        await expect.poll(() => heard.b).toEqual([paused]);
        operation.connectionClosed({ id: 1 });
        expect(await first).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
        return { second, heardByA: heard.a.length, attemptFile, id };
      });
      await expect.poll(() => heard.b.length, { timeout: 60_000 }).toBeGreaterThan(1);
      expect(heard.a).toHaveLength(heardByA);
      expect(await second).toMatchObject({ kind: 'ready', outcome: 'started' });
      const settled = await second;
      const listed = discover().find(
        (item) => item.kind === 'imported' && item.contentRoot === folder,
      );
      if (settled.kind !== 'ready' || listed?.kind !== 'imported')
        throw new Error('Missing ready or listed brain');
      expect(existsSync(attemptFile)).toBe(false);
      expect(id).toBe(listed.projectId);
      expect(heard.a[0]).toMatchObject({ projectId: listed.projectId });
      expect(settled.projectId).toBe(listed.projectId);
      for (const frame of [...heard.a, ...heard.b]) expect(frame.projectId).toBe(listed.projectId);
      for (const progress of [...heard.a, ...heard.b]) expectDocumentCounts(progress, notes);
    },
    120_000,
  );

  test('a folder start resumes its interrupted import by the same brain id', async () => {
    const folder = folderOfNotes('interrupted', 2000);
    const target = { kind: 'folder', folder } as const;
    const first = harness();
    let published: { file: string; id: string } | undefined;
    const stopped = await first.operation.start(startRequest('first', target), APP, (frame) => {
      if (published !== undefined || frame.phase !== 'importing') return;
      const child = first.spawned[0];
      const token = child?.spawnargs.find((arg) => arg.startsWith('--import-attempt-file='));
      if (!child || !token) return;
      const file = token.slice('--import-attempt-file='.length);
      published = { file, id: readFileSync(file, 'utf8') };
      child.kill('SIGKILL');
    });
    expect(stopped.kind).toBe('failed');
    if (!published) throw new Error('the first import was never interrupted');
    expect(existsSync(published.file)).toBe(false);

    const next = harness();
    const frames: StartBrainServerProgress[] = [];
    const ready = await next.operation.start(startRequest('resume', target), APP, (frame) =>
      frames.push(frame),
    );
    expect(ready).toMatchObject({ kind: 'ready', projectId: published.id });
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.projectId === published.id)).toBe(true);
    expect(next.spawned[0]?.spawnargs.some((arg) => arg.startsWith('--import-attempt-file='))).toBe(
      false,
    );
  }, 120_000);

  test("a supervised first import is reported when its server's import progress record is first seen, and again when that record goes while the server still runs, once the import's outcome is on disk", async () => {
    const folder = newFolder('notes');
    const gate = join(home, 'import-record-gate');
    const record = () => listedImportPath(folder);
    const held = heldImportRecordRemoval(gate);
    const told: { readonly recordThere: boolean }[] = [];
    const { operation } = harness({
      spawn: held.start,
      onFirstImportChange: () => told.push({ recordThere: existsSync(record()) }),
    });
    const entryOf = () =>
      discover().find((entry) => entry.kind !== 'named' && entry.contentRoot === folder);
    try {
      const reply = operation.start(startRequest('window-1', { kind: 'folder', folder }), APP);
      await expect
        .poll(() => told.length, { timeout: 60_000, message: 'the first sighting was told' })
        .toBeGreaterThan(0);
      expect(told[0]).toEqual({ recordThere: true });
      const server = readyServer(await reply);
      await expect
        .poll(() => existsSync(`${gate}.held`), {
          timeout: 60_000,
          message: 'the server reached the removal of its import progress record',
        })
        .toBe(true);
      expect(server.pid).toBe(held.spawned[0]?.pid);
      expect(existsSync(record())).toBe(true);
      expect(entryOf()).toMatchObject({ kind: 'imported', projectId: expect.any(String) });
      expect(entryOf()).not.toHaveProperty('opening');
      expect(told.every(({ recordThere }) => recordThere)).toBe(true);

      writeFileSync(gate, '');

      await expect
        .poll(() => told.some(({ recordThere }) => !recordThere), {
          timeout: 30_000,
          message: 'the record going was told',
        })
        .toBe(true);
      expect(held.spawned[0]?.exitCode).toBeNull();
      expect(held.spawned[0]?.signalCode).toBeNull();
    } finally {
      writeFileSync(gate, '');
    }
  }, 120_000);

  test("a supervised first import is not reported as ended when every clock its supervisor reads jumps past its import progress record's freshness window, as when the computer sleeps, and is reported as ended once that record goes", async () => {
    const jumpClocks = fakeEveryClock();
    const folder = newFolder('notes');
    const gate = join(home, 'import-record-gate');
    const record = () => listedImportPath(folder);
    const held = heldImportRecordRemoval(gate);
    let jumped = false;
    let importLetEnd = false;
    let waitsAfterJump = 0;
    const told: { readonly importLetEnd: boolean; readonly recordThere: boolean }[] = [];
    const { operation } = harness({
      spawn: held.start,
      now: () => Date.now(),
      waitBetweenImportReads: (ms) => {
        if (jumped) waitsAfterJump += 1;
        return sleep(ms);
      },
      onFirstImportChange: () => told.push({ importLetEnd, recordThere: existsSync(record()) }),
    });
    try {
      const server = readyServer(
        await operation.start(startRequest('window-1', { kind: 'folder', folder }), APP),
      );
      await expect
        .poll(() => existsSync(`${gate}.held`), {
          timeout: 60_000,
          message: 'the server reached the removal of its import progress record',
        })
        .toBe(true);
      expect(server.pid).toBe(held.spawned[0]?.pid);
      expect(parseLocalImportProgress(readFileSync(record(), 'utf8'))?.pid).toBe(server.pid);
      const toldBeforeJump = told.length;

      jumpClocks(LOCAL_IMPORT_PROGRESS_STALE_MS + 1);
      jumped = true;

      await expect
        .poll(() => told.length > toldBeforeJump || waitsAfterJump > 1, {
          timeout: 30_000,
          message: 'the record was read again after the clocks jumped',
        })
        .toBe(true);
      expect(told.slice(toldBeforeJump)).toEqual([]);

      importLetEnd = true;
      writeFileSync(gate, '');

      await expect
        .poll(() => told.length > toldBeforeJump, {
          timeout: 30_000,
          message: 'the end of the import was told',
        })
        .toBe(true);
      expect(told.slice(toldBeforeJump)).toEqual([{ importLetEnd: true, recordThere: false }]);
      expect(held.spawned[0]?.exitCode).toBeNull();
      expect(held.spawned[0]?.signalCode).toBeNull();
    } finally {
      writeFileSync(gate, '');
    }
  }, 120_000);

  test("a supervised first import whose server could not remove its import progress record is reported as ended only once the supervisor's reads across the record's freshness window have shown nothing new, while the server still runs", async () => {
    const folder = newFolder('notes');
    const refused = join(home, 'import-record-refused');
    const record = () => listedImportPath(folder);
    const held = refusedImportRecordRemoval(refused);
    let readsHurried = false;
    let recordRenewed = false;
    let renewingWaits = 0;
    let waitsSinceRenewal = 0;
    let waitsSinceRenewalWhenTold: number | undefined;
    let windowInReads = Number.POSITIVE_INFINITY;
    const renewRecord = () => {
      const current = parseLocalImportProgress(readFileSync(record(), 'utf8'));
      if (current === null) throw new Error('the left-behind record could not be read');
      writeFileSync(
        record(),
        `${JSON.stringify({ ...current, updatedAt: current.updatedAt + 1 })}\n`,
      );
    };
    const told: { readonly readsHurried: boolean; readonly recordRenewed: boolean }[] = [];
    const { operation } = harness({
      spawn: held.start,
      waitBetweenImportReads: (ms) => {
        if (!readsHurried) return sleep(ms);
        windowInReads = Math.ceil(LOCAL_IMPORT_PROGRESS_STALE_MS / ms);
        if (recordRenewed && renewingWaits++ % 3 === 0) {
          renewRecord();
          waitsSinceRenewal = 0;
        } else waitsSinceRenewal += 1;
        return immediate();
      },
      onFirstImportChange: () => {
        told.push({ readsHurried, recordRenewed });
        if (readsHurried) waitsSinceRenewalWhenTold ??= waitsSinceRenewal;
      },
    });
    const server = readyServer(
      await operation.start(startRequest('window-1', { kind: 'folder', folder }), APP),
    );
    await expect
      .poll(() => existsSync(refused), {
        timeout: 60_000,
        message: "the server's removal of its import progress record was refused",
      })
      .toBe(true);
    expect(server.pid).toBe(held.spawned[0]?.pid);
    expect(parseLocalImportProgress(readFileSync(record(), 'utf8'))?.pid).toBe(server.pid);
    expect(told.some((entry) => entry.readsHurried)).toBe(false);

    recordRenewed = true;
    readsHurried = true;

    await expect
      .poll(() => told.some((entry) => entry.readsHurried) || renewingWaits > 2 * windowInReads, {
        timeout: 30_000,
        message:
          "the record kept being renewed across more reads than twice the record's freshness window",
      })
      .toBe(true);
    expect(told.filter((entry) => entry.readsHurried)).toEqual([]);

    recordRenewed = false;

    await expect
      .poll(() => told.some((entry) => entry.readsHurried), {
        timeout: 30_000,
        message: 'the end of the import was told once its left-behind record had shown nothing new',
      })
      .toBe(true);
    expect(told.filter((entry) => entry.readsHurried)).toEqual([
      { readsHurried: true, recordRenewed: false },
    ]);
    expect(waitsSinceRenewalWhenTold).toBeGreaterThanOrEqual(windowInReads);
    expect(existsSync(record())).toBe(true);
    expect(held.spawned[0]?.exitCode).toBeNull();
    expect(held.spawned[0]?.signalCode).toBeNull();
  }, 120_000);

  test.skipIf(process.platform === 'win32')(
    "a start waiting on its server's first import is not ended when that server is frozen and every clock its supervisor reads jumps past the start's deadline, its one extension and the import progress record's freshness window, as when the computer sleeps, and becomes ready once the import goes on",
    async () => {
      const jumpClocks = fakeEveryClock();
      const readyTimeoutMs = 30_000;
      const folder = folderOfNotes('notes', 2000);
      let asleep = false;
      let readsAfterWaking = 0;
      const logged: string[] = [];
      const { operation, spawned, supervisor } = harness({
        readyTimeoutMs,
        now: () => Date.now(),
        log: (message) => logged.push(message),
        waitBetweenImportReads: (ms) => {
          if (asleep) readsAfterWaking += 1;
          return sleep(ms);
        },
      });
      const { promise: froze, resolve: freeze } = Promise.withResolvers<ChildProcess>();
      let frozen = false;
      let settled = false;
      const reply = operation
        .start(startRequest('window-1', { kind: 'folder', folder }), APP, (progress) => {
          const importing = spawned[0];
          if (frozen || progress.phase !== 'importing' || importing === undefined) return;
          frozen = true;
          importing.kill('SIGSTOP');
          freeze(importing);
        })
        .finally(() => {
          settled = true;
        });
      const server = await Promise.race([
        froze,
        reply.then((answer) => {
          throw new Error(
            `the start answered before its first import reached its importing phase: ${JSON.stringify(answer)}`,
          );
        }),
      ]);
      onTestFinished(() => {
        server.kill('SIGCONT');
      });
      const held = () => supervisor.processes().some(({ pid }) => pid === server.pid);
      const whileAsleep = await resumingAfter(server, async () => {
        jumpClocks(readyTimeoutMs + LOCAL_IMPORT_PROGRESS_STALE_MS + 1);
        asleep = true;
        await expect
          .poll(() => readsAfterWaking >= 2 || !held() || settled, {
            timeout: 30_000,
            message: "the supervisor read the frozen import's record twice after its clocks jumped",
          })
          .toBe(true);
        return { held: held(), settled, serving: supervisor.status()[0]?.serving };
      });
      expect(whileAsleep, logged.join('\n')).toEqual({
        held: true,
        settled: false,
        serving: 'starting',
      });
      expect(readyServer(await reply).pid).toBe(server.pid);
      expect(spawned).toHaveLength(1);
    },
    120_000,
  );

  test('after a window leaves a start, a cancel by the last wait still counted stops it', async () => {
    const folder = newFolder('notes');
    const target = { kind: 'folder', folder } as const;
    const gate = join(home, 'gate');
    const gated = gatedServerStart(gate);
    let reached = 0;
    const { start, operation, supervisor } = harness(
      { spawn: gated.start },
      { reachedSupervisor: () => reached++ },
    );
    const first = start(target, { waiterId: 'window-a' });
    await expect.poll(() => supervisor.status()[0]?.serving, { timeout: 10_000 }).toBe('starting');
    expect(await operation.leave({ waiterId: 'window-a' }, APP)).toEqual({ kind: 'left' });
    expect(await first).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    const second = start(target, { waiterId: 'window-b' });
    await expect.poll(() => reached, { timeout: 10_000 }).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await operation.cancel({ waiterId: 'window-b' }, APP)).toEqual({ kind: 'canceling' });
    expect(await second).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    const [child] = gated.spawned;
    if (child === undefined) throw new Error('The start spawned no server');
    await expect
      .poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 15_000 })
      .toBe(true);
    expect(gated.spawned).toHaveLength(1);
    await expect
      .poll(() => supervisor.status()[0], { timeout: 10_000 })
      .toMatchObject({ serving: 'stopped', owner: null });
  }, 60_000);

  test('the app reads where a brain lives by its id, and nothing starts', async () => {
    const folderId = await importedFolder('docs');
    const unreadableId = randomUUID();
    mkdirSync(join(brainsRoot(), unreadableId), { recursive: true });
    writeFileSync(
      join(brainsRoot(), unreadableId, 'project.sqlite'),
      'this is not a database file at all, sorry',
    );
    const { operation, supervisor, spawned } = harness();
    expect(await operation.locate({ projectId: folderId }, APP)).toEqual({
      kind: 'folder',
      folder: join(home, 'docs'),
    });
    expect(await operation.locate({ projectId: randomUUID() }, APP)).toEqual({ kind: 'not-found' });
    expect(await operation.locate({ projectId: unreadableId }, APP)).toEqual({
      kind: 'unreadable',
    });
    await expect(
      operation.locate({ projectId: folderId }, { id: 2, client: 'cli' }),
    ).rejects.toThrow('Only the app');
    expect(spawned).toHaveLength(0);
    expect(supervisor.status()).toEqual([]);
  });

  test('starting a legacy database-only brain by id returns its Cloud destination when converted or an explicit end-of-support refusal otherwise', async () => {
    const convertedId = randomUUID();
    const convertedDir = join(brainsRoot(), 'moved-legacy');
    mkdirSync(convertedDir, { recursive: true });
    writeFileSync(
      join(convertedDir, 'project.json'),
      JSON.stringify({
        version: 2,
        name: 'moved-legacy',
        projectId: convertedId,
        conversion: {
          state: 'converted',
          projectUrl: 'https://cloud.example/acme/moved-legacy',
          cloudProjectId: 'brn_cloud_moved',
          attemptId: 'att-1',
          at: '2026-11-01T00:00:00.000Z',
        },
      }),
    );

    const legacyId = randomUUID();
    const legacyDir = join(brainsRoot(), 'retired-legacy');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, 'project.json'),
      JSON.stringify({ version: 1, name: 'retired-legacy', projectId: legacyId }),
    );
    writeFileSync(join(legacyDir, 'project.sqlite'), 'legacy-db');

    const { start, spawned } = harness();
    expect(await start({ kind: 'id', projectId: convertedId })).toEqual({
      kind: 'failed',
      failure: {
        kind: 'project-converted',
        message: expect.stringContaining('https://cloud.example/acme/moved-legacy'),
        conversion: {
          state: 'converted',
          projectUrl: 'https://cloud.example/acme/moved-legacy',
        },
      },
    });
    expect(await start({ kind: 'id', projectId: legacyId })).toEqual({
      kind: 'failed',
      failure: {
        kind: 'project-open-refused',
        message: expect.stringContaining(legacyDir),
      },
    });
    expect(spawned).toHaveLength(0);
  });
});
