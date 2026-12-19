import { ChildProcess, fork, spawn, spawnSync } from 'node:child_process';
import { channel, tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  BRAIN_DIAGNOSTIC_FILES,
  brainLocatorFileName,
  LOCAL_DIR,
  type LocalImportProgressRecord,
  OK_CHANNEL_ENV,
  OPENKNOWLEDGE_DIR,
  parseLocalImportProgress,
} from '@inkeep/openknowledge-core';
import { brainLockDir, importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LocalBrainsSchema,
  LocalDeviceSettingsSchema,
  LocalEndpointEventSchema,
  type LocalListedBrain,
} from '@inkeep/openknowledge-core/local-api';
import {
  BRAIN_CHECK_EXIT_WAIT_MS,
  LOCAL_HOST_SANDBOX_MARKER,
  type LocalEndpointValue,
  OK_TEST_STATE_ROOT_ENV,
  okBrainLogsDir,
  readSettingsAtStart,
  type StartBrainServerProgress,
  StartBrainServerProgressSchema,
  SYNC_CHILD_STOP_BUDGET_MS,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import {
  checkLocalBrainFolder,
  conversionRecordPath,
  discoverLocalBrains,
  listLocalBrainRecords,
  localBrainCheck,
  localBrainsRoot,
  markBrainConverted,
  markBrainConverting,
  openLocalBrain,
  recordImportedBrain,
} from '@inkeep/openknowledge-local-brain';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { lockBaseUrl, readServerLock } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type WebSocket from 'ws';
import { holdFirstOpenCheck } from '../../../../node-sqlite-host/src/first-open-window.test-helper.ts';
import { brainCliSubprocesses } from '../../brain/subprocess.test-helper.ts';
import { answerBrainQuestion } from '../../brain-checks/answer.ts';
import {
  type HeldBrainChecks,
  type HeldRead,
  type HelperEntry,
  heldBrainChecks,
  heldRead,
  STAND_IN_HELPER,
} from '../../brain-checks/brain-checks.test-helper.ts';
import { BRAIN_CHECK_HELPER_COMMAND } from '../../brain-checks/helper-command.ts';
import { STAND_IN_ENV } from '../../brain-checks/stand-in.test-helper.ts';
import { initFolderInChild } from '../../commands/init-folder.test-helper.ts';
import type { BrainFolderTrash } from '../children/local-brain-deletion.ts';
import type { SupervisorOptions } from '../children/supervisor.ts';
import {
  openPageSession,
  openPageSocket,
  type PageSession,
  UNSERVED_PATH,
} from '../endpoint/page-stand-in.test-helper.ts';
import { endRegisteredProcesses } from '../registry/end-registered.ts';
import * as brainWatch from '../status/brain-watch.ts';
import { filesHolding } from '../testing/files-holding.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { ENDPOINT_LOG_LINES_PER_KIND } from './endpoint-log.ts';

vi.mock('../auth/host-auth.ts', () => ({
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

const supervisorOptions = vi.hoisted((): SupervisorOptions[] => []);
vi.mock('../children/supervisor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../children/supervisor.ts')>();
  return {
    ...actual,
    createBrainSupervisor: (options: SupervisorOptions) => {
      supervisorOptions.push(options);
      return actual.createBrainSupervisor(options);
    },
  };
});

const { runBackgroundHost } = await import('./run-host.ts');
const {
  CANCEL_BRAIN_SERVER_START_REQUEST,
  connectControlSocket,
  DELETE_LOCAL_BRAIN_REQUEST,
  HOLD_REQUEST,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} = await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;

const heldBound = (): Promise<void> => new Promise<void>(() => undefined);
const SHELL = resolve(import.meta.dirname, '../../../dist/public');
const SERVER_OPTIONS = { reactShellDistDir: SHELL, terminalAuthAvailable: false } as const;
const CLOUD_BRAIN_ID = '9d1c6f0a-2b3e-4c5d-8e7f-0a1b2c3d4e5f';

let hostHome: HostHome;
let host: Host | undefined;
let clients: Client[];
let sessions: PageSession[];
let streams: WebSocket[];
let servers: ChildProcess[];
let folderHosts: LocalFolderHost[];
let heldChecks: { release(): void }[];
let heldReads: HeldRead[];
let releases: (() => void)[];

beforeEach(() => {
  hostHome = createHostHome();
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
  clients = [];
  sessions = [];
  streams = [];
  servers = [];
  folderHosts = [];
  heldChecks = [];
  heldReads = [];
  releases = [];
  supervisorOptions.length = 0;
});

afterEach(async () => {
  for (const release of releases) release();
  for (const read of heldReads) await read.close();
  for (const stream of streams) stream.terminate();
  for (const session of sessions) await session.close();
  for (const client of clients) client.close();
  for (const check of heldChecks) check.release();
  for (const folderHost of folderHosts) await folderHost.close();
  await host?.stop('stop');
  host = undefined;
  for (const server of servers) await ended(server);
  const { left } = await endRegisteredProcesses(
    hostHome.paths,
    {},
    undefined,
    undefined,
    (entry) => entry.kind === 'project-server',
  );
  expect(left).toEqual([]);
  hostHome.remove();
}, 60_000);

function serverEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: hostHome.home,
    USERPROFILE: hostHome.home,
    [OK_TEST_STATE_ROOT_ENV]: hostHome.paths.stateRoot,
  };
}

async function ended(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill('SIGKILL');
  await exited;
}

async function startAppHost(
  helper: {
    readonly brainCheckHelper?: HelperEntry;
    readonly env?: NodeJS.ProcessEnv;
    readonly bound?: 'held' | 'product' | (() => Promise<void>);
    readonly menuDiscoveryReuseMs?: number;
    readonly brainFolderTrash?: BrainFolderTrash | null;
    readonly kind?: 'app' | 'cli';
  } = {},
): Promise<Host> {
  const { bound = 'held', kind = 'app', ...rest } = helper;
  const started = await runBackgroundHost({
    kind,
    trigger: kind,
    home: hostHome.home,
    channel: 'cloud',
    cliEntry: CLI_ENTRY,
    env: serverEnv(),
    port: await freePort(),
    bundlePath: null,
    ...(bound === 'product' ? {} : { brainCheckBound: bound === 'held' ? heldBound : bound }),
    ...rest,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  return started;
}

async function stuckFolderHost(
  brain: { readonly brainId: string },
  question: 'entry' | 'folder' = 'entry',
): Promise<{ read: HeldRead; started: Host }> {
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const started = await startAppHost({
    brainCheckHelper: STAND_IN_HELPER,
    ...(question === 'entry' ? { bound: 'product' as const } : {}),
    env: {
      ...serverEnv(),
      [STAND_IN_ENV.name]: brain.brainId,
      [STAND_IN_ENV.kind]: question,
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  return { read, started };
}

function residentKiB(pid: number): string {
  const read =
    process.platform === 'win32'
      ? spawnSync(
          'powershell',
          ['-NoProfile', '-Command', `[math]::Round((Get-Process -Id ${pid}).WorkingSet64 / 1KB)`],
          { encoding: 'utf8' },
        )
      : spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
  const figure = read.status === 0 ? read.stdout.trim() : '';
  return /^\d+$/.test(figure) ? figure : 'not taken';
}

const STAND_IN_DRIVER = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
const [standIn, entry, ...rest] = process.argv.slice(2);
const realFork = childProcess.fork;
childProcess.fork = (modulePath, args, options) =>
  Array.isArray(args) && args[0] === '${BRAIN_CHECK_HELPER_COMMAND}'
    ? realFork(standIn, [], options)
    : realFork(modulePath, args, options);
syncBuiltinESMExports();
process.argv = [process.argv[0], entry, ...rest];
await import(pathToFileURL(entry).href);
`;

async function connect(started: Host, client: 'app' | 'tray' = 'app'): Promise<Client> {
  const connected = await connectControlSocket(started.paths.controlSocketPath, {
    client,
    version: 'test',
  });
  clients.push(connected);
  if (client === 'app') await connected.request(HOLD_REQUEST, {});
  return connected;
}

async function readEndpoint(client: Client) {
  return LocalEndpointReplySchema.parse(await client.request(LOCAL_ENDPOINT_REQUEST, {}));
}

function folderWithNote(name: string): string {
  const folder = join(hostHome.home, name);
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(folder, 'note.md'), `# ${name}\n`);
  return realpathSync.native(folder);
}

async function folderBrain(
  name: string,
  alias: 'named' | 'unnamed' = 'named',
  initialName?: string,
) {
  const folder = folderWithNote(name);
  const brain = await openLocalBrain({
    projectDir: folder,
    initialName,
    folder,
    stateRoot: hostHome.paths.stateRoot,
  });
  brain.close();
  if (alias === 'named') {
    await recordImportedBrain({
      projectsRoot: localBrainsRoot(hostHome.paths.stateRoot),
      projectId: brain.projectId,
      contentRoot: brain.folder,
    });
  }
  return { brainId: brain.projectId, folder };
}

function initializedFolder(name: string, notes: number): string {
  const folder = join(hostHome.home, name);
  mkdirSync(folder);
  for (let index = 0; index < notes; index++)
    writeFileSync(
      join(folder, `note-${index}.md`),
      `# Note ${index}\n\nA line of note ${index}.\n`,
    );
  const init = initFolderInChild(folder, { env: serverEnv() });
  expect(init.status, init.stderr).toBe(0);
  return realpathSync.native(folder);
}

function importRecordOf(folder: string): LocalImportProgressRecord | null {
  const brain = discoverLocalBrains({ stateRoot: hostHome.paths.stateRoot }).find(
    (entry) => entry.kind !== 'named' && entry.contentRoot === folder,
  );
  if (!brain) return null;
  const path = importProgressPath(brain.directory);
  return existsSync(path) ? parseLocalImportProgress(readFileSync(path, 'utf8')) : null;
}

async function heldFirstOpen(name: string) {
  const check = holdFirstOpenCheck();
  heldChecks.push(check);
  const folder = folderWithNote(name);
  const folderHost = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: hostHome.paths.stateRoot,
    authorityRegistryPath: join(hostHome.home, 'authority', 'registry.sqlite'),
    skillsHome: join(hostHome.home, 'skills'),
  });
  folderHosts.push(folderHost);
  folderHost.opening?.catch(() => undefined);
  await check.checking;
  const lock = readServerLock(folderHost.lockDir);
  expect(lock !== null && lockBaseUrl(lock) !== null, 'the held first open serves').toBe(true);
  return { folder, folderHost, check, brainId: folderHost.localBrain.project.projectId };
}

function brainIdOf(folder: string): string {
  const brainId = discoverLocalBrains({ stateRoot: hostHome.paths.stateRoot }).find(
    (entry) => entry.contentRoot === folder,
  )?.projectId;
  if (brainId === undefined)
    throw new Error(`No brain on this computer records an id for the folder ${folder}.`);
  return brainId;
}

function recordedCreatedAt(brainId: string): string {
  const path = join(localBrainsRoot(hostHome.paths.stateRoot), brainId, 'project.sqlite');
  const store = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const row: unknown = store
      .prepare('SELECT created_at FROM brains WHERE brain_id = ?')
      .get(brainId);
    if (
      typeof row !== 'object' ||
      row === null ||
      !('created_at' in row) ||
      typeof row.created_at !== 'number'
    )
      throw new Error(`The store ${path} has no record of when brain ${brainId} was created.`);
    return new Date(row.created_at).toISOString();
  } finally {
    store.close();
  }
}

function listedFolder(
  brain: { readonly brainId: string; readonly folder: string },
  availability: LocalListedBrain['availability'],
  lastOpenedAt: string | null = null,
): LocalListedBrain {
  return {
    id: brain.brainId,
    name: basename(brain.folder),
    description: '',
    lastOpenedAt,
    createdAt: recordedCreatedAt(brain.brainId),
    folder: brain.folder,
    availability,
  };
}

async function visit(apiOrigin: string, brainId: string): Promise<string> {
  const answer = await fetch(`${apiOrigin}/v1/me/brains/${brainId}/mark-opened`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });
  expect(answer.status, await answer.clone().text()).toBe(200);
  const opened = (await answer.json()) as { readonly lastOpenedAt: string };
  return opened.lastOpenedAt;
}

async function brainsPage(value: LocalEndpointValue, query?: string) {
  const session = await openPageSession(value);
  sessions.push(session);
  const answer = await session.request({
    path: query === undefined ? LOCAL_BRAINS_PATH : `${LOCAL_BRAINS_PATH}?${query}`,
  });
  expect(answer.status).toBe(200);
  return LocalBrainsSchema.parse(JSON.parse(answer.body));
}

async function thisComputersBrains(value: LocalEndpointValue) {
  return (await brainsPage(value)).items;
}

async function eventStream(value: LocalEndpointValue) {
  const opened = await openPageSocket(value, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  streams.push(opened.socket);
  const types: string[] = [];
  opened.socket.on('message', (data) =>
    types.push(LocalEndpointEventSchema.parse(JSON.parse(String(data))).type),
  );
  return types;
}

test('this computer’s list names each folder brain by the id its open returned and its folder, and keeps the folder of a brain whose folder moved away', async () => {
  const wiki = await folderBrain('wiki');
  const value = await readEndpoint(await connect(await startAppHost()));

  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]);

  renameSync(wiki.folder, `${wiki.folder}-moved`);

  expect(await thisComputersBrains(value)).toEqual([
    listedFolder(wiki, { kind: 'unavailable', reason: 'folder-missing' }),
  ]);
}, 40_000);

test('a folder brain is listed with no last open until its own server records a visit, and then with the time that visit answered', async () => {
  const wiki = await folderBrain('wiki');
  const app = await connect(await startAppHost());
  const value = await readEndpoint(app);
  const available = { kind: 'available' } as const;

  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, available)]);

  const reply = readStartBrainServerReply(
    await app.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'window-1',
      target: { kind: 'id', projectId: wiki.brainId },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  if (reply.kind !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(reply)}`);
  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, available)]);

  const openedAt = await visit(reply.server.apiOrigin, wiki.brainId);

  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, available, openedAt)]);
}, 120_000);

test('a visited folder brain whose folder goes away keeps its last open in this computer’s list', async () => {
  const value = await readEndpoint(await connect(await startAppHost()));
  const folder = folderWithNote('wiki');
  const folderHost = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: hostHome.paths.stateRoot,
    authorityRegistryPath: join(hostHome.home, 'authority', 'registry.sqlite'),
    skillsHome: join(hostHome.home, 'skills'),
  });
  folderHosts.push(folderHost);
  await folderHost.opening;
  const wiki = { brainId: folderHost.localBrain.project.projectId, folder };
  const openedAt = await visit(folderHost.url, wiki.brainId);
  folderHosts.splice(folderHosts.indexOf(folderHost), 1);
  await folderHost.close();

  renameSync(folder, `${folder}-moved`);

  expect(await thisComputersBrains(value)).toEqual([
    listedFolder(wiki, { kind: 'unavailable', reason: 'folder-missing' }, openedAt),
  ]);
}, 60_000);

test('a folder brain opened while the background process runs sends `brains` to every open event stream, and a read then lists it', async () => {
  const value = await readEndpoint(await connect(await startAppHost()));
  const first = await eventStream(value);
  const second = await eventStream(value);

  const wiki = await folderBrain('wiki');

  await vi.waitFor(() => expect(first).toContain('brains'), { timeout: 10_000 });
  await vi.waitFor(() => expect(second).toContain('brains'), { timeout: 10_000 });
  await vi.waitFor(
    async () =>
      expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]),
    { timeout: 10_000 },
  );
}, 40_000);

test('a brain deleted through the app tells every open event stream, and a read then lists only the brain left', async () => {
  const wiki = await folderBrain('wiki');
  const notes = await folderBrain('notes');
  const app = await connect(await startAppHost());
  const value = await readEndpoint(app);
  const available = { kind: 'available' } as const;
  expect(await thisComputersBrains(value)).toHaveLength(2);
  const types = await eventStream(value);
  const before = types.length;

  expect(
    await app.request(DELETE_LOCAL_BRAIN_REQUEST, {
      brainId: wiki.brainId,
      moveFolderToTrash: false,
      requestId: 'delete-1',
    }),
  ).toEqual({ kind: 'deleted', folder: { path: wiki.folder, outcome: 'kept' } });

  await vi.waitFor(() => expect(types.slice(before)).toContain('brains'), { timeout: 10_000 });
  expect(await thisComputersBrains(value)).toEqual([listedFolder(notes, available)]);
  expect(existsSync(wiki.folder)).toBe(true);
}, 60_000);

async function brainCall(value: LocalEndpointValue, method: 'GET' | 'DELETE', path: string) {
  const session = await openPageSession(value);
  sessions.push(session);
  const answer = await session.request({ method, path });
  return { status: answer.status, json: JSON.parse(answer.body) as unknown };
}

test('one brain is read by its ID and deleted over the local endpoint, keeping its folder, and is then not found', async () => {
  const wiki = await folderBrain('wiki');
  const notes = await folderBrain('notes');
  const value = await readEndpoint(await connect(await startAppHost()));
  const available = { kind: 'available' } as const;
  const path = `${LOCAL_BRAINS_PATH}/${wiki.brainId}`;

  expect(await brainCall(value, 'GET', path)).toEqual({
    status: 200,
    json: listedFolder(wiki, available),
  });
  expect(await brainCall(value, 'DELETE', path)).toEqual({
    status: 200,
    json: { brainId: wiki.brainId, folder: { path: wiki.folder, outcome: 'kept' } },
  });

  expect(readFileSync(join(wiki.folder, 'note.md'), 'utf8')).toBe('# wiki\n');
  expect(await thisComputersBrains(value)).toEqual([listedFolder(notes, available)]);
  expect(await brainCall(value, 'GET', path)).toMatchObject({ status: 404 });
  expect(await brainCall(value, 'DELETE', path)).toMatchObject({ status: 404 });
}, 60_000);

test.each([
  {
    trash: 'none on this computer',
    folderTrash: null,
    refusal: { status: 409, json: { code: 'TRASH_UNAVAILABLE' } },
  },
  {
    trash: 'refusing',
    folderTrash: async () => ({
      kind: 'refused' as const,
      trash: 'permission-denied' as const,
      detail: 'The folder is in use.',
    }),
    refusal: { status: 409, json: { code: 'TRASH_REFUSED' } },
  },
])(
  'a delete asking for the Trash with a Trash $trash is refused and leaves the brain listed with its folder',
  async ({ folderTrash, refusal }) => {
    const wiki = await folderBrain('wiki');
    const value = await readEndpoint(
      await connect(await startAppHost({ brainFolderTrash: folderTrash })),
    );
    const path = `${LOCAL_BRAINS_PATH}/${wiki.brainId}`;

    const checked = checkLocalBrainFolder(wiki.brainId, { stateRoot: hostHome.paths.stateRoot });
    expect(checked.kind).toBe('present');
    const expected =
      folderTrash !== null &&
      checked.kind === 'present' &&
      checked.directoryIdentity === 'same-without-second-part'
        ? { status: 409, json: { code: 'FOLDER_NOT_CONFIRMED' } }
        : refusal;
    expect(await brainCall(value, 'DELETE', `${path}?moveFolderToTrash=true`)).toMatchObject(
      expected,
    );

    expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]);
    expect(readFileSync(join(wiki.folder, 'note.md'), 'utf8')).toBe('# wiki\n');
  },
  60_000,
);

test('a local delete advises retry only while the Cloud move is running', async () => {
  const { brainId, folder } = await folderBrain('notes');
  const { stateRoot } = hostHome.paths;
  const session = await openPageSession(await readEndpoint(await connect(await startAppHost())));
  sessions.push(session);
  const remove = () =>
    session.request({ method: 'DELETE', path: `${LOCAL_BRAINS_PATH}/${brainId}` });
  const move = FolderLock.holdBrainLifecycle({ projectId: brainId, stateDir: stateRoot });
  if ('heldBy' in move) throw new Error('The move could not reserve the brain.');
  try {
    await markBrainConverting(folder, {
      stateRoot,
      projectUrl: `https://cloud.example.test/projects/${CLOUD_BRAIN_ID}`,
      cloudProjectId: CLOUD_BRAIN_ID,
      attemptId: 'attempt-1',
    });
    const active = await remove();
    expect(active.status).toBe(409);
    expect(JSON.parse(active.body)).toMatchObject({ code: 'CONCURRENT_OPERATION' });
    expect(active.headers['retry-after']).toBeDefined();
  } finally {
    move.release();
  }

  const interrupted = await remove();
  expect(interrupted.status).toBe(409);
  expect(JSON.parse(interrupted.body)).toMatchObject({
    code: 'CLOUD_MOVE_INCOMPLETE',
  });
  expect(interrupted.headers['retry-after']).toBeUndefined();

  writeFileSync(conversionRecordPath(stateRoot, folder), '{');
  const unreadable = await remove();
  expect(unreadable.status).toBe(409);
  expect(JSON.parse(unreadable.body)).toMatchObject({
    code: 'CLOUD_MOVE_STATUS_UNKNOWN',
  });
  expect(unreadable.headers['retry-after']).toBeUndefined();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# notes\n');
}, 60_000);

test('a delete with a query it does not take is refused as a bad request and deletes nothing', async () => {
  const wiki = await folderBrain('wiki');
  const value = await readEndpoint(await connect(await startAppHost()));

  expect(
    await brainCall(
      value,
      'DELETE',
      `${LOCAL_BRAINS_PATH}/${wiki.brainId}?moveFolderToTrash=maybe`,
    ),
  ).toMatchObject({ status: 400 });
  expect(await thisComputersBrains(value)).toHaveLength(1);
}, 60_000);

test('a brain moved to the Cloud is left out of this computer’s list, and another brain stays in it', async () => {
  const wiki = await folderBrain('wiki');
  const notes = await folderBrain('notes');
  const value = await readEndpoint(await connect(await startAppHost()));
  const available = { kind: 'available' } as const;
  const both = await thisComputersBrains(value);
  expect(both).toHaveLength(2);
  expect(both).toEqual(
    expect.arrayContaining([listedFolder(wiki, available), listedFolder(notes, available)]),
  );

  await markBrainConverted(wiki.folder, {
    stateRoot: hostHome.paths.stateRoot,
    projectUrl: `https://cloud.example.test/projects/${CLOUD_BRAIN_ID}`,
    cloudProjectId: CLOUD_BRAIN_ID,
    attemptId: 'attempt-1',
  });

  expect(await thisComputersBrains(value)).toEqual([listedFolder(notes, available)]);
}, 40_000);

test.skipIf(process.platform === 'win32')(
  'a first import another program runs is listed as setting up while it reads the folder, and as setup incomplete once that program is gone',
  async () => {
    const value = await readEndpoint(await connect(await startAppHost()));
    const notes = 2000;
    const folder = initializedFolder('notes', notes);
    const log = openSync(join(hostHome.home, 'server.log'), 'w');
    const server = spawn(process.execPath, [CLI_ENTRY, 'start', '--no-open-browser'], {
      cwd: folder,
      env: serverEnv(),
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    servers.push(server);
    await expect
      .poll(() => importRecordOf(folder), {
        timeout: 60_000,
        message: 'the server records that it reads the folder',
      })
      .toMatchObject({ pid: server.pid, phase: 'importing' });
    server.kill('SIGSTOP');
    const paused = importRecordOf(folder);
    expect(paused).toMatchObject({ pid: server.pid, phase: 'importing' });
    expect(paused?.done).toBeLessThan(notes);

    const reading = await thisComputersBrains(value);
    expect(reading).toEqual([
      listedFolder({ brainId: brainIdOf(folder), folder }, { kind: 'setting_up' }),
    ]);

    await ended(server);

    expect(await thisComputersBrains(value)).toEqual([
      listedFolder({ brainId: brainIdOf(folder), folder }, { kind: 'setup_incomplete' }),
    ]);
  },
  120_000,
);

test('a first import whose check is running is listed as setting up, and as setup incomplete once its check fails while its server is still up', async () => {
  const value = await readEndpoint(await connect(await startAppHost()));
  const held = await heldFirstOpen('notes');

  expect(await thisComputersBrains(value)).toEqual([listedFolder(held, { kind: 'setting_up' })]);

  held.check.fail('note.md');
  await expect(held.folderHost.opening).rejects.toThrow();
  const lock = readServerLock(held.folderHost.lockDir);
  expect(lock !== null && lockBaseUrl(lock) !== null, 'the failed first open still serves').toBe(
    true,
  );

  expect(await thisComputersBrains(value)).toEqual([
    listedFolder(held, { kind: 'setup_incomplete' }),
  ]);
}, 60_000);

test('a first import whose check is running is listed as setting up, and as available once its check passes', async () => {
  const value = await readEndpoint(await connect(await startAppHost()));
  const held = await heldFirstOpen('notes');

  expect(await thisComputersBrains(value)).toEqual([listedFolder(held, { kind: 'setting_up' })]);

  held.check.release();
  await held.folderHost.opening;

  expect(await thisComputersBrains(value)).toEqual([listedFolder(held, { kind: 'available' })]);
}, 60_000);

test('a later page read after the supervisor reports a first import’s end lists afresh, so a brain the first page’s check saw setting up is listed as available', async () => {
  const alpha = await heldFirstOpen('alpha');
  const beta = await heldFirstOpen('beta');
  const [earlier, later] =
    alpha.brainId < beta.brainId ? ([alpha, beta] as const) : ([beta, alpha] as const);
  const watchLocalBrains = brainWatch.watchLocalBrains;
  const watch = vi
    .spyOn(brainWatch, 'watchLocalBrains')
    .mockImplementationOnce((options) =>
      watchLocalBrains({ ...options, changed: () => undefined }),
    );
  onTestFinished(() => watch.mockRestore());

  const value = await readEndpoint(
    await connect(await startAppHost({ menuDiscoveryReuseMs: 60 * 60_000 })),
  );
  const firstImportChanged = supervisorOptions.at(-1)?.onFirstImportChange;
  if (firstImportChanged === undefined)
    throw new Error('the background process gave its supervisor no first import callback');

  const firstPage = await brainsPage(value, 'limit=1');
  expect(firstPage.items).toEqual([listedFolder(earlier, { kind: 'setting_up' })]);
  expect(firstPage.nextCursor).toEqual(expect.any(String));
  const laterPage = `limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`;

  later.check.release();
  await later.folderHost.opening;
  expect((await brainsPage(value, laterPage)).items).toEqual([
    listedFolder(later, { kind: 'setting_up' }),
  ]);

  firstImportChanged();

  expect((await brainsPage(value, laterPage)).items).toEqual([
    listedFolder(later, { kind: 'available' }),
  ]);
}, 60_000);

test('a brain that already exists, started through the control connection, sends `brains` to an event stream opened before the start, and a read then lists it as available', async () => {
  const wiki = await folderBrain('wiki');
  const app = await connect(await startAppHost());
  const value = await readEndpoint(app);
  const types = await eventStream(value);

  const reply = readStartBrainServerReply(
    await app.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'window-1',
      target: { kind: 'id', projectId: wiki.brainId },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  expect(reply).toMatchObject({ kind: 'ready', outcome: 'started', projectId: wiki.brainId });

  await vi.waitFor(() => expect(types).toContain('brains'), { timeout: 10_000 });
  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]);
}, 120_000);

test.skipIf(process.platform === 'win32')(
  'a brain whose folder is removed while its server runs is then listed as missing, after a `brains` event (not on Windows, which refuses to remove a folder a running server holds open)',
  async () => {
    const wiki = await folderBrain('wiki');
    const app = await connect(await startAppHost());
    const value = await readEndpoint(app);
    const reply = readStartBrainServerReply(
      await app.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: 'window-1',
        target: { kind: 'id', projectId: wiki.brainId },
        serverOptions: SERVER_OPTIONS,
      }),
    );
    expect(reply).toMatchObject({ kind: 'ready', outcome: 'started', projectId: wiki.brainId });
    const types = await eventStream(value);

    renameSync(wiki.folder, `${wiki.folder}-moved`);

    await vi.waitFor(() => expect(types).toContain('brains'), { timeout: 30_000 });
    await vi.waitFor(
      async () =>
        expect(await thisComputersBrains(value)).toEqual([
          listedFolder(wiki, { kind: 'unavailable', reason: 'folder-missing' }),
        ]),
      { timeout: 30_000 },
    );
  },
  120_000,
);

test('during a first import the background process starts, the reads made on `brains` follow the order of a first import’s states and end at available', async () => {
  const app = await connect(await startAppHost());
  const value = await readEndpoint(app);
  const folder = initializedFolder('notes', 2000);
  const opened = await openPageSocket(value, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  streams.push(opened.socket);
  const reads: LocalListedBrain[][] = [];
  let reading = Promise.resolve();
  opened.socket.on('message', (data) => {
    if (LocalEndpointEventSchema.parse(JSON.parse(String(data))).type !== 'brains') return;
    reading = reading.then(async () => {
      reads.push(await thisComputersBrains(value));
    });
  });

  const frames: StartBrainServerProgress[] = [];
  const reply = readStartBrainServerReply(
    await app.request(
      START_BRAIN_SERVER_REQUEST,
      {
        mode: 'start-or-reuse',
        waiterId: 'window-1',
        target: { kind: 'folder', folder },
        serverOptions: SERVER_OPTIONS,
      },
      { onProgress: (frame) => frames.push(StartBrainServerProgressSchema.parse(frame)) },
    ),
  );
  if (reply.kind !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(reply)}`);
  const config = (await (
    await fetch(`${reply.server.apiOrigin}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    })
  ).json()) as {
    readonly projectId?: unknown;
  };
  if (typeof config.projectId !== 'string')
    throw new Error(`the server reported no brain id: ${JSON.stringify(config)}`);
  expect(frames[0]?.projectId).toBe(config.projectId);
  expect(frames.some((frame) => frame.phase === 'importing' && frame.done < frame.total)).toBe(
    true,
  );
  for (const frame of frames) expect(frame.projectId).toBe(config.projectId);
  expect(reply.projectId).toBe(config.projectId);
  const brain = { brainId: config.projectId, folder };

  await vi.waitFor(
    () => expect(reads.at(-1)).toEqual([listedFolder(brain, { kind: 'available' })]),
    { timeout: 60_000 },
  );
  await reading;
  const statesInOrder = [
    [],
    [listedFolder(brain, { kind: 'setup_incomplete' })],
    [listedFolder(brain, { kind: 'setting_up' })],
    [listedFolder(brain, { kind: 'available' })],
  ];
  const steps = reads.map((read) =>
    statesInOrder.findIndex((state) => isDeepStrictEqual(state, read)),
  );
  expect(steps, JSON.stringify(reads)).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
}, 120_000);

test('a brain whose folder does not answer is listed as unchecked with its name and folder, and the background process answers another read and its control connection while the check stays held', async () => {
  const wiki = await folderBrain('wiki');
  const { read, started } = await stuckFolderHost(wiki);
  const app = await connect(started);
  const value = await readEndpoint(app);

  const first = thisComputersBrains(value);
  releases.push((await read.engaged()).release);

  expect(await first).toEqual([listedFolder(wiki, { kind: 'unchecked' })]);
  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'unchecked' })]);
  expect(await app.request('status', {})).toMatchObject({ pid: process.pid, host: 'app' });
}, 60_000);

test('a folder that answers after its read sends `brains`, and the read made on it lists the brain as available', async () => {
  const wiki = await folderBrain('wiki');
  const { read, started } = await stuckFolderHost(wiki);
  const value = await readEndpoint(await connect(started));
  const held = await read.engaged();
  releases.push(held.release);
  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'unchecked' })]);
  const events = await eventStream(value);

  held.release();

  await vi.waitFor(() => expect(events).toContain('brains'), { timeout: 30_000 });
  await vi.waitFor(
    async () =>
      expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]),
    { timeout: 30_000 },
  );
}, 60_000);

test('two reads that arrive while a folder is being checked share that check, and both list the brain as available once it answers', async () => {
  const wiki = await folderBrain('wiki');
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const starting = startAppHost({
    brainCheckHelper: STAND_IN_HELPER,
    env: {
      ...serverEnv(),
      [STAND_IN_ENV.name]: wiki.brainId,
      [STAND_IN_ENV.kind]: 'entry',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  (await read.engaged()).release();
  const value = await readEndpoint(await connect(await starting));

  const first = thisComputersBrains(value);
  const held = await read.engaged();
  releases.push(held.release);
  const window = await openPageSession(value);
  sessions.push(window);
  const second = window.open({ path: LOCAL_BRAINS_PATH });
  await window.request({ path: LOCAL_ACCOUNT_PATH });
  held.release();

  const available = [listedFolder(wiki, { kind: 'available' })];
  expect(await first).toEqual(available);
  await second.outcome;
  expect(LocalBrainsSchema.parse(JSON.parse(String(second.received()))).items).toEqual(available);
}, 60_000);

test('a brain made while a read is listing is in what that read answers', async () => {
  const alpha = await folderBrain('alpha');
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const starting = startAppHost({
    brainCheckHelper: STAND_IN_HELPER,
    env: {
      ...serverEnv(),
      [STAND_IN_ENV.name]: alpha.brainId,
      [STAND_IN_ENV.kind]: 'entry',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  (await read.engaged()).release();
  const value = await readEndpoint(await connect(await starting));
  const events = await eventStream(value);

  const listing = thisComputersBrains(value);
  releases.push((await read.engaged()).release);
  const beta = await folderBrain('beta');
  await vi.waitFor(() => expect(events).toContain('brains'), { timeout: 30_000 });
  const window = await openPageSession(value);
  sessions.push(window);
  const windowRead = window.open({ path: LOCAL_BRAINS_PATH });
  await window.request({ path: LOCAL_ACCOUNT_PATH });
  read.answerEveryRead();

  const both = expect.arrayContaining([
    listedFolder(alpha, { kind: 'available' }),
    listedFolder(beta, { kind: 'available' }),
  ]);
  const listed = await listing;
  expect(listed).toHaveLength(2);
  expect(listed).toEqual(both);
  await windowRead.outcome;
  const windowListed = LocalBrainsSchema.parse(JSON.parse(String(windowRead.received()))).items;
  expect(windowListed).toHaveLength(2);
  expect(windowListed).toEqual(both);
}, 60_000);

const STARTUP_LOCATOR_TEST_MS = 60_000;
const STARTUP_LOCATOR_STOP_RESERVE_MS = SYNC_CHILD_STOP_BUDGET_MS + BRAIN_CHECK_EXIT_WAIT_MS;

function startupLocatorDeadline(signal: AbortSignal) {
  const deadline = performance.now() + STARTUP_LOCATOR_TEST_MS - STARTUP_LOCATOR_STOP_RESERVE_MS;
  return () => {
    signal.throwIfAborted();
    const timeout = deadline - performance.now();
    if (timeout <= 0) throw new Error('the startup locator observation expired');
    return { timeout };
  };
}

test.for([
  { description: 'an already-named', alias: 'named', databaseBusy: false, namingReads: false },
  { description: 'an unnamed', alias: 'unnamed', databaseBusy: false, namingReads: true },
  { description: 'a database-busy', alias: 'named', databaseBusy: true, namingReads: false },
] as const)(
  'startup holds at most one helper on the locator of $description imported folder',
  async ({ alias, databaseBusy, namingReads }, { task, signal }) => {
    const remaining = startupLocatorDeadline(signal);
    const wiki = await folderBrain('wiki', alias);
    const filename = brainLocatorFileName('cloud');
    const directory = join(wiki.folder, OPENKNOWLEDGE_DIR, LOCAL_DIR);
    const locator = join(directory, filename);
    mkdirSync(directory, { recursive: true });
    renameSync(join(brainLockDir(wiki.folder, 'folder'), filename), locator);
    const stateRoot = hostHome.paths.stateRoot;
    const imported = discoverLocalBrains({ stateRoot });
    if (alias === 'named') {
      expect(imported).toMatchObject([
        { kind: 'imported', projectId: wiki.brainId, alias: 'wiki' },
      ]);
    } else {
      expect(imported).toMatchObject([
        { kind: 'unavailable', projectId: wiki.brainId, reason: 'not-yet-named' },
      ]);
      expect(imported[0]).not.toHaveProperty('alias');
    }

    const busyStore = databaseBusy
      ? new Database(join(localBrainsRoot(stateRoot), wiki.brainId, 'project.sqlite'), {
          fileMustExist: true,
        })
      : undefined;
    if (busyStore) {
      releases.push(() => busyStore.close());
      busyStore.pragma('locking_mode = EXCLUSIVE');
      busyStore.exec('BEGIN EXCLUSIVE');
      expect(
        listLocalBrainRecords({ stateRoot, whenDatabaseBusy: 'answer-at-once' }),
      ).toMatchObject([{ projectId: wiki.brainId, reason: 'database-busy' }]);
    }

    const gatePath = join(hostHome.home, 'locator-read-gate.sqlite');
    const gate = new Database(gatePath);
    releases.push(() => {
      if (gate.open) gate.close();
    });
    gate.exec('CREATE TABLE gate (value INTEGER); BEGIN EXCLUSIVE');
    const entry = resolve(import.meta.dirname, '../../brain-checks/held-locator.test-helper.ts');
    const args = [locator, gatePath, String(STARTUP_LOCATOR_TEST_MS)];
    const env: NodeJS.ProcessEnv = {
      HOME: hostHome.home,
      USERPROFILE: hostHome.home,
      [OK_CHANNEL_ENV]: 'cloud',
      [OK_TEST_STATE_ROOT_ENV]: hostHome.paths.stateRoot,
      OK_LOCAL_DEV_PROFILE: hostHome.home,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TMPDIR: hostHome.home,
      TMP: hostHome.home,
      TEMP: hostHome.home,
    };
    const workers = new Map<ChildProcess, Set<string>>();
    const measurementErrors: { pid: number | undefined; error: unknown }[] = [];
    const launches = tracingChannel('child_process.spawn').end;
    const remember = (event: unknown) => {
      if (!event || typeof event !== 'object' || !('process' in event)) return;
      const child = event.process;
      if (
        !(child instanceof ChildProcess) ||
        !child.spawnargs.includes(entry) ||
        !child.spawnargs.includes(locator)
      )
        return;
      const messages = new Set<string>();
      child.on('message', (message) => {
        if (typeof message === 'string') messages.add(message);
        if (message && typeof message === 'object' && 'locatorError' in message)
          measurementErrors.push({ pid: child.pid, error: message.locatorError });
      });
      workers.set(child, messages);
      servers.push(child);
    };
    launches.subscribe(remember);
    onTestFinished(() => launches.unsubscribe(remember));
    const started = await startAppHost({
      brainCheckHelper: { entry, args },
      bound: 'product',
      env,
    });
    const client = await connect(started);
    const status = await client.request('status', {});
    expect(status).toMatchObject({ host: 'app', pid: process.pid });
    const endpoint = await readEndpoint(client);

    const holdsLocator = (child: ChildProcess) => {
      const messages = workers.get(child);
      return (
        child.exitCode === null &&
        child.signalCode === null &&
        messages?.has(locator) === true &&
        !messages.has('read-finished')
      );
    };
    const requested = new Set<ChildProcess>();
    const startup = await vi.waitFor(() => {
      expect(workers.size, 'no startup helper was observed').toBeGreaterThan(0);
      for (const child of workers.keys()) {
        if (child.connected && !requested.has(child)) {
          requested.add(child);
          child.send('checkpoint', () => undefined);
        }
      }
      const sample = [...workers].map(([child, messages]) => ({
        pid: child.pid,
        checkpoint: messages.has('checkpoint'),
        holding: holdsLocator(child),
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      }));
      expect(
        sample.filter(
          (row) =>
            !row.holding && !row.checkpoint && row.exitCode === null && row.signalCode === null,
        ),
        'startup helpers still processing earlier work',
      ).toEqual([]);
      return sample;
    }, remaining());
    expect(
      startup.filter(
        (row) => row.pid === undefined || (row.exitCode !== null && row.exitCode !== 0),
      ),
      'startup helper failed',
    ).toEqual([]);
    const startupPids = startup.map(({ pid }) => pid);
    const heldPids = startup.filter(({ holding }) => holding).map(({ pid }) => pid);

    const probe = fork(entry, [...args, wiki.brainId], {
      execPath: process.execPath,
      execArgv: [],
      cwd: hostHome.home,
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    expect(startupPids).not.toContain(probe.pid);
    await vi.waitFor(() => {
      expect(measurementErrors, 'locator identity could not be measured').toEqual([]);
      expect(holdsLocator(probe), `the control ${probe.pid} holds ${locator}`).toBe(true);
    }, remaining());
    for (const [child, messages] of workers)
      expect(messages.has('read-finished'), `helper ${child.pid} finished before release`).toBe(
        false,
      );
    const { dev, ino } = lstatSync(locator, { bigint: true });
    launches.unsubscribe(remember);
    gate.close();
    busyStore?.close();
    await vi.waitFor(
      () =>
        expect(
          probe.exitCode !== null || probe.signalCode !== null,
          'the control exits once the gate is released',
        ).toBe(true),
      remaining(),
    );
    const probeResult = [probe.exitCode, probe.signalCode];
    expect(probeResult).toEqual([0, null]);
    await vi.waitFor(async () => {
      expect(await thisComputersBrains(endpoint)).toEqual([
        listedFolder(wiki, { kind: 'available' }),
      ]);
    }, remaining());
    client.close();
    await started.stop('stop');
    host = undefined;
    await Promise.all([...workers.keys()].map(ended));
    const evidence = {
      alias,
      locator,
      fileIdentity: { device: String(dev), inode: String(ino) },
      hostPid: process.pid,
      controlReady: true,
      availableAfterRelease: wiki.brainId,
      startupPids,
      startup,
      heldPids,
      probe: { pid: probe.pid, exit: probeResult },
      exits: [...workers.keys()].map(({ pid, exitCode, signalCode }) => ({
        pid,
        exitCode,
        signalCode,
      })),
    };
    Object.assign(task.meta, { startupLocator: evidence });
    expect(heldPids.length, JSON.stringify(evidence)).toBeLessThanOrEqual(1);
    if (namingReads)
      expect(heldPids, `startup naming read no locator: ${JSON.stringify(evidence)}`).toHaveLength(
        1,
      );
  },
  STARTUP_LOCATOR_TEST_MS,
);

test('startup shows the stored brain name in the first menu after an unnamed imported folder returns', async () => {
  const brain = await folderBrain('Team Notes', 'unnamed', 'Field notebook');
  const stateRoot = hostHome.paths.stateRoot;
  const moved = join(hostHome.home, 'moved');
  renameSync(brain.folder, moved);
  expect(discoverLocalBrains({ stateRoot })).toMatchObject([
    { projectId: brain.brainId, kind: 'unavailable', reason: 'folder-missing' },
  ]);

  const first = await startAppHost();
  await first.stop('stop');
  host = undefined;
  renameSync(moved, brain.folder);
  expect(discoverLocalBrains({ stateRoot })).toMatchObject([
    { projectId: brain.brainId, kind: 'unavailable', reason: 'not-yet-named' },
  ]);

  const tray = await connect(await startAppHost(), 'tray');
  expect(await tray.request('menu-view', { menuOpen: false })).toMatchObject({
    local: [{ id: brain.brainId, name: 'Field notebook' }],
  });
}, 60_000);

test('the naming helper names only imports included in its completed checks', async () => {
  const discovery = { stateRoot: hostHome.paths.stateRoot };
  const checked = await folderBrain('checked', 'unnamed');
  const found = localBrainCheck(checked.brainId, discovery);
  expect(found?.entry).toMatchObject({ projectId: checked.brainId, reason: 'not-yet-named' });
  if (found?.binding === undefined) throw new Error('Expected the checked import to be recorded');
  const later = await folderBrain('later', 'unnamed');

  await expect(
    answerBrainQuestion({
      kind: 'name-brains',
      discovery,
      checked: [{ entry: found.entry, binding: found.binding }],
    }),
  ).resolves.toEqual({ result: { named: 1, failed: [] } });
  expect(discoverLocalBrains(discovery)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ projectId: checked.brainId, kind: 'imported', alias: 'checked' }),
      expect.objectContaining({ projectId: later.brainId, reason: 'not-yet-named' }),
    ]),
  );
});

test(
  'a full listing shares the naming check and leaves the next unchecked folder for a later listing',
  async ({ signal }) => {
    const remaining = startupLocatorDeadline(signal);
    const discovery = { stateRoot: hostHome.paths.stateRoot };
    const brains = await Promise.all([
      folderBrain('alpha', 'unnamed'),
      folderBrain('beta', 'unnamed'),
      folderBrain('gamma', 'unnamed'),
    ]);
    const [first, naming, next] = brains.sort((a, b) => a.brainId.localeCompare(b.brainId));
    for (const brain of [first, next]) {
      await recordImportedBrain({
        projectsRoot: localBrainsRoot(discovery.stateRoot),
        projectId: brain.brainId,
        contentRoot: brain.folder,
      });
    }
    const locator = join(brainLockDir(naming.folder, 'folder'), brainLocatorFileName());
    const gatePath = join(hostHome.home, 'naming-read.sqlite');
    const gate = new Database(gatePath);
    releases.push(() => {
      if (gate.open) gate.close();
    });
    gate.exec('CREATE TABLE gate (value INTEGER); BEGIN EXCLUSIVE');
    const bound = Promise.withResolvers<void>();
    const arrived: (string | undefined)[] = [];
    const holders = new Set<ChildProcess>();
    let refused = 0;
    let listingBound = bound.promise;
    const pool: HeldBrainChecks = heldBrainChecks({
      discovery,
      env: serverEnv(),
      cwd: hostHome.home,
      helper: {
        entry: resolve(import.meta.dirname, '../../brain-checks/held-locator.test-helper.ts'),
        args: [locator, gatePath, String(STARTUP_LOCATOR_TEST_MS)],
      },
      bound: () => listingBound,
      listingHelpers: 1,
      onLateAnswer: ({ entry }) => {
        arrived.push(entry.projectId);
      },
      event: (fields) => {
        if (fields.event === 'brain-checks.no-answer' && fields.cause === 'listing-limit')
          refused++;
        if (fields.event === 'brain-checks.helper-started') {
          const child = pool.children.at(-1);
          child?.on('message', (message) => {
            if (message === locator) holders.add(child);
          });
        }
      },
    });
    try {
      const starting = pool.checks.nameBrains();
      await vi.waitFor(() => expect(holders.size).toBe(1), remaining());
      bound.resolve();
      expect(await starting).toEqual({ kind: 'unanswered' });
      const listed = await pool.checks.list();
      expect(listed.map(({ entry }) => entry.projectId)).toEqual([
        first.brainId,
        naming.brainId,
        next.brainId,
      ]);
      expect(refused, 'only the fresh check should be refused at capacity').toBe(1);
      gate.close();
      await vi.waitFor(
        () => expect(arrived.toSorted()).toEqual([first.brainId, naming.brainId]),
        remaining(),
      );
      expect(holders.size, 'the listing and the namer share the held read').toBe(1);
      listingBound = heldBound();
      expect(
        (await pool.checks.list()).find(({ entry }) => entry.projectId === next.brainId)?.entry,
      ).toMatchObject({ kind: 'imported', projectId: next.brainId });
    } finally {
      if (gate.open) gate.close();
      await pool.close();
    }
  },
  STARTUP_LOCATOR_TEST_MS,
);

function namingWithHeldLocator(locator: string) {
  const gatePath = join(hostHome.home, 'naming-read.sqlite');
  const gate = new Database(gatePath);
  releases.push(() => {
    if (gate.open) gate.close();
  });
  gate.exec('CREATE TABLE gate (value INTEGER); BEGIN EXCLUSIVE');
  const holders = new Set<ChildProcess>();
  const pool: HeldBrainChecks = heldBrainChecks({
    discovery: { stateRoot: hostHome.paths.stateRoot },
    env: serverEnv(),
    cwd: hostHome.home,
    helper: {
      entry: resolve(import.meta.dirname, '../../brain-checks/held-locator.test-helper.ts'),
      args: [locator, gatePath, String(STARTUP_LOCATOR_TEST_MS)],
    },
    bound: heldBound,
    event: (fields) => {
      if (fields.event !== 'brain-checks.helper-started') return;
      const child = pool.children.at(-1);
      child?.on('message', (message) => {
        if (message === locator) holders.add(child);
      });
    },
  });
  return {
    pool,
    holders,
    release: () => {
      if (gate.open) gate.close();
    },
  };
}

function listedEntry(brainId: string) {
  return discoverLocalBrains({ stateRoot: hostHome.paths.stateRoot }).find(
    (entry) => entry.projectId === brainId,
  );
}

const byBrainId = (one: { brainId: string }, other: { brainId: string }) =>
  one.brainId.localeCompare(other.brainId);

test(
  "startup naming names a reachable unnamed import while an earlier-sorting import's folder does not answer",
  async ({ signal }) => {
    const remaining = startupLocatorDeadline(signal);
    const [stalled, reachable] = (
      await Promise.all([folderBrain('alpha', 'unnamed'), folderBrain('beta', 'unnamed')])
    ).toSorted(byBrainId);
    const locator = join(brainLockDir(stalled.folder, 'folder'), brainLocatorFileName());
    const { pool, holders, release } = namingWithHeldLocator(locator);
    try {
      const naming = pool.checks.nameBrains();
      await vi.waitFor(() => expect(holders.size).toBe(1), remaining());
      await vi.waitFor(
        () =>
          expect(listedEntry(reachable.brainId)).toMatchObject({
            kind: 'imported',
            alias: basename(reachable.folder),
          }),
        remaining(),
      );
      expect(
        listedEntry(stalled.brainId),
        'the import whose folder does not answer is still waiting on its own check',
      ).toMatchObject({ reason: 'not-yet-named' });
      expect(holders.size, 'one helper reads the folder that does not answer').toBe(1);
      release();
      expect(await naming).toEqual({
        kind: 'answered',
        value: { named: 2, failed: [], unnamed: 0 },
      });
    } finally {
      release();
      await pool.close();
    }
  },
  STARTUP_LOCATOR_TEST_MS,
);

test(
  'startup naming checks one import at a time at a folder two imports record, and names an import elsewhere meanwhile',
  async ({ signal }) => {
    const remaining = startupLocatorDeadline(signal);
    const earlier = await folderBrain('shared', 'unnamed');
    renameSync(earlier.folder, join(hostHome.home, 'shared-earlier'));
    const reimported = await folderBrain('shared', 'unnamed');
    const elsewhere = await folderBrain('elsewhere', 'unnamed');
    const [first, second] = [earlier, reimported].toSorted(byBrainId);
    expect(
      [first, second, elsewhere].toSorted(byBrainId),
      'both imports at the shared folder are asked before the one elsewhere',
    ).toEqual([first, second, elsewhere]);
    expect(listedEntry(earlier.brainId)).toMatchObject({ reason: 'folder-changed' });
    expect(listedEntry(reimported.brainId)).toMatchObject({ reason: 'not-yet-named' });
    const locator = join(brainLockDir(reimported.folder, 'folder'), brainLocatorFileName());
    const { pool, holders, release } = namingWithHeldLocator(locator);
    try {
      const naming = pool.checks.nameBrains();
      await vi.waitFor(() => expect(holders.size).toBe(1), remaining());
      await vi.waitFor(
        () =>
          expect(listedEntry(elsewhere.brainId)).toMatchObject({
            kind: 'imported',
            alias: 'elsewhere',
          }),
        remaining(),
      );
      expect(holders.size, 'one helper reads the shared folder while it does not answer').toBe(1);
      expect(listedEntry(reimported.brainId)).toMatchObject({ reason: 'not-yet-named' });
      release();
      expect(await naming).toEqual({
        kind: 'answered',
        value: { named: 2, failed: [], unnamed: 0 },
      });
      expect(listedEntry(reimported.brainId)).toMatchObject({ kind: 'imported', alias: 'shared' });
      expect(listedEntry(earlier.brainId)).toMatchObject({ reason: 'folder-changed' });
    } finally {
      release();
      await pool.close();
    }
  },
  STARTUP_LOCATOR_TEST_MS,
);

test('a brain whose name cannot be written at startup is logged by its id and error code when its helper answers after startup stopped waiting on naming', async () => {
  const blocked = await folderBrain('blocked', 'unnamed');
  mkdirSync(join(localBrainsRoot(hostHome.paths.stateRoot), blocked.brainId, 'local.json'));
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const namingBound = Promise.withResolvers<void>();
  const starting = startAppHost({
    brainCheckHelper: STAND_IN_HELPER,
    bound: () => namingBound.promise,
    env: {
      ...serverEnv(),
      [STAND_IN_ENV.name]: blocked.brainId,
      [STAND_IN_ENV.kind]: 'name-brains',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  const write = await read.engaged();
  heldChecks.push(write);
  namingBound.resolve();
  const started = await starting;
  const brainCheckLines = () =>
    readFileSync(started.paths.logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"event":"brain-checks.'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const namingFailures = () =>
    brainCheckLines().filter(({ event }) => event === 'brain-checks.naming-failed');
  expect(brainCheckLines()).toContainEqual(
    expect.objectContaining({
      event: 'brain-checks.unanswered',
      question: 'name-brains',
      waitingOn: ['name-brains'],
    }),
  );
  expect(namingFailures(), 'the held write has not been tried yet').toEqual([]);

  write.release();

  await vi.waitFor(
    () =>
      expect(namingFailures()).toEqual([
        expect.objectContaining({
          event: 'brain-checks.naming-failed',
          brainId: blocked.brainId,
          failure: expect.stringMatching(/^E[A-Z]+$/),
        }),
      ]),
    { timeout: 30_000 },
  );
  expect(listedEntry(blocked.brainId)).toMatchObject({ reason: 'not-yet-named' });
}, 60_000);

test('a brain whose database is held busy while a read runs is listed as unchecked with its name from its record, and once the database is free it sends `brains` and lists in full', async () => {
  const wiki = await folderBrain('wiki');
  const database = join(localBrainsRoot(hostHome.paths.stateRoot), wiki.brainId, 'project.sqlite');
  const holder = new Database(database);
  releases.push(() => holder.close());
  holder.pragma('locking_mode = EXCLUSIVE');
  holder.exec('BEGIN EXCLUSIVE');
  holder.exec('CREATE TABLE held_by_the_test (held INTEGER)');
  const reader = new Database(database, { readonly: true, timeout: 0 });
  expect(() => reader.prepare('SELECT 1 FROM sqlite_master').get()).toThrow(
    expect.objectContaining({ code: 'SQLITE_BUSY' }),
  );
  reader.close();
  let held = false;
  const value = await readEndpoint(
    await connect(await startAppHost({ bound: () => (held ? heldBound() : Promise.resolve()) })),
  );

  expect(await thisComputersBrains(value)).toEqual([
    {
      id: wiki.brainId,
      name: 'wiki',
      description: '',
      lastOpenedAt: null,
      createdAt: null,
      folder: null,
      availability: { kind: 'unchecked' },
    },
  ]);
  const events = await eventStream(value);
  expect(await thisComputersBrains(value)).toEqual([
    expect.objectContaining({ id: wiki.brainId, availability: { kind: 'unchecked' } }),
  ]);

  held = true;
  holder.close();

  await vi.waitFor(() => expect(events).toContain('brains'), { timeout: 30_000 });
  await vi.waitFor(
    async () =>
      expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'available' })]),
    { timeout: 30_000 },
  );
}, 60_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a brain whose folder cannot be looked at is listed as unchecked, and one whose folder was removed as missing',
  async () => {
    const locked = await folderBrain(join('locked', 'wiki'));
    const gone = await folderBrain('gone');
    const value = await readEndpoint(await connect(await startAppHost()));
    rmSync(gone.folder, { recursive: true, force: true });
    const parent = join(hostHome.home, 'locked');
    chmodSync(parent, 0o000);
    releases.push(() => chmodSync(parent, 0o700));
    expect(() => lstatSync(locked.folder)).toThrow(expect.objectContaining({ code: 'EACCES' }));

    const listed = await thisComputersBrains(value);

    expect(listed).toHaveLength(2);
    expect(listed).toEqual(
      expect.arrayContaining([
        listedFolder(locked, { kind: 'unchecked' }),
        listedFolder(gone, { kind: 'unavailable', reason: 'folder-missing' }),
      ]),
    );
  },
  60_000,
);

test('a read answers an internal error, never an empty list or a missing brain, when no brain check helper can be started', async () => {
  const wiki = await folderBrain('wiki');
  const value = await readEndpoint(
    await connect(
      await startAppHost({
        brainCheckHelper: { entry: join(hostHome.home, 'no-such-helper.mjs'), args: [] },
      }),
    ),
  );
  const session = await openPageSession(value);
  sessions.push(session);

  const answer = await session.request({ path: LOCAL_BRAINS_PATH });

  expect(answer.status).toBe(500);
  expect(answer.body).toContain('could not be listed');
  expect(JSON.parse(answer.body)).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const single = await session.request({ path: `${LOCAL_BRAINS_PATH}/${wiki.brainId}` });
  expect(single.status).toBe(500);
  expect(JSON.parse(single.body)).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
}, 60_000);

test('an open by id waits for its folder to answer, and the window’s cancel ends it as canceled', async () => {
  const wiki = await folderBrain('wiki');
  const { read, started } = await stuckFolderHost(wiki, 'folder');
  const app = await connect(started);
  const opening = app.request(START_BRAIN_SERVER_REQUEST, {
    mode: 'start-or-reuse',
    waiterId: 'window-1',
    target: { kind: 'id', projectId: wiki.brainId },
    serverOptions: SERVER_OPTIONS,
  });
  releases.push((await read.engaged()).release);

  await app.request(CANCEL_BRAIN_SERVER_START_REQUEST, { waiterId: 'window-1' });

  expect(readStartBrainServerReply(await opening)).toEqual({
    kind: 'failed',
    failure: { kind: 'canceled', message: 'Opening this brain was canceled.' },
  });
}, 60_000);

test('a real background process stops with a clean exit while its brain check helper is stuck in a read, and nothing reads the held path once that read is released', async () => {
  const wiki = await folderBrain('wiki');
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const driver = join(hostHome.home, 'stand-in-driver.mjs');
  writeFileSync(driver, STAND_IN_DRIVER);
  const background = startHostProcess(hostHome, [], {
    before: [driver, STAND_IN_HELPER.entry],
    env: {
      ...hostHome.env,
      [STAND_IN_ENV.name]: wiki.brainId,
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  servers.push(background.child);
  const held = await read.engaged();
  releases.push(held.release);
  (await background.confirmed()).control.close();

  await stopHostAndServers(hostHome.paths);

  expect(await background.exited).toBe(0);
  held.release();
  await held.readerGone();
}, 90_000);

test('the brain check helper forked from the built tool answers its first question', async () => {
  const started = performance.now();
  const helper = fork(CLI_ENTRY, [BRAIN_CHECK_HELPER_COMMAND], {
    execPath: process.execPath,
    execArgv: [],
    cwd: hostHome.home,
    env: serverEnv(),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  servers.push(helper);
  const answered = new Promise((resolve) => helper.once('message', resolve));
  helper.send({
    id: 0,
    question: { kind: 'records', discovery: { stateRoot: hostHome.paths.stateRoot } },
  });

  expect(await answered).toEqual({ id: 0, answer: { records: [] } });

  const firstAnswerMs = Math.round(performance.now() - started);
  const pid = helper.pid;
  console.log(
    `brain check helper on ${process.platform}: first answer after ${firstAnswerMs} ms; resident memory ${pid === undefined ? 'not taken' : residentKiB(pid)} KiB`,
  );
}, 60_000);

test('the app’s background process answers its endpoint’s value as soon as hello completes, the same each time, and serves it', async () => {
  const app = await connect(await startAppHost());

  const value = await readEndpoint(app);
  expect(await readEndpoint(app)).toEqual(value);

  const session = await openPageSession(value);
  expect((await session.request()).status).toBe(404);
  await session.close();
  expect(await openPageSocket(value, { path: UNSERVED_PATH })).toEqual({
    kind: 'refused',
    status: 404,
  });
}, 40_000);

test('only the app reads the endpoint’s value, and the request takes no fields', async () => {
  const started = await startAppHost();
  const tray = await connect(started, 'tray');
  const app = await connect(started);

  await expect(tray.request(LOCAL_ENDPOINT_REQUEST, {})).rejects.toMatchObject({
    code: 'unsupported',
  });
  await expect(app.request(LOCAL_ENDPOINT_REQUEST, { since: 1 })).rejects.toMatchObject({
    code: 'bad-request',
  });
}, 40_000);

test('a stop closes the endpoint’s event streams as going away and stops it accepting, and the next launch has a new certificate and capability', async () => {
  const first = await readEndpoint(await connect(await startAppHost()));
  const stream = await openPageSocket(first, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (stream.kind !== 'open') throw new Error(`the event stream was refused (${stream.status})`);
  const closed = new Promise<number>((resolve) => stream.socket.once('close', resolve));

  await host?.stop('stop');
  host = undefined;

  expect(await closed).toBe(1001);
  await expect(openPageSession(first)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

  const second = await readEndpoint(await connect(await startAppHost()));

  expect(second.fingerprint256).not.toBe(first.fingerprint256);
  expect(second.capability).not.toBe(first.capability);
}, 40_000);

test('no file under the background process’s home holds the capability or a private key after admitted and refused calls', async () => {
  const started = await startAppHost();
  const value = await readEndpoint(await connect(started));
  const session = await openPageSession(value);
  expect((await session.request()).status).toBe(404);
  expect((await session.request({ headers: { origin: 'https://pages.example' } })).status).toBe(
    403,
  );
  await session.close();
  expect(
    await openPageSocket(value, {
      path: UNSERVED_PATH,
      headers: { origin: 'https://pages.example' },
    }),
  ).toEqual({ kind: 'refused', status: 403 });
  const secrets = [value.capability, `ok-cap.${value.capability}`, 'PRIVATE KEY'];

  expect(filesHolding(hostHome.home, secrets)).toEqual([]);
  const refusals = readFileSync(started.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('local-endpoint.refused'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map(({ reason, upgrade }) => ({ reason, upgrade }));
  expect(refusals).toEqual([
    { reason: 'origin', upgrade: false },
    { reason: 'origin', upgrade: true },
  ]);
  const planted = join(hostHome.home, 'planted');
  writeFileSync(planted, `openknowledge-local-capability: ${value.capability}`);
  expect(filesHolding(hostHome.home, secrets)).toEqual([planted]);
}, 40_000);

test('a caller that keeps being refused gets its lines written up to their rate, and the count of the rest once the background process stops', async () => {
  const started = await startAppHost();
  const value = await readEndpoint(await connect(started));
  const session = await openPageSession(value);
  const refusals = ENDPOINT_LOG_LINES_PER_KIND + 2;
  for (let sent = 0; sent < refusals; sent++)
    expect((await session.request({ headers: { origin: 'https://pages.example' } })).status).toBe(
      403,
    );
  await session.close();

  await host?.stop('stop');
  host = undefined;

  const endpointLines = readFileSync(started.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('"event":"local-endpoint.'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map(({ event, reason, count }) => ({ event, reason, count }));
  expect(endpointLines).toEqual([
    ...Array.from({ length: ENDPOINT_LOG_LINES_PER_KIND }, () => ({
      event: 'local-endpoint.refused',
      reason: 'origin',
      count: undefined,
    })),
    { event: 'local-endpoint.held-back', reason: 'origin', count: 2 },
  ]);
}, 40_000);

test('the app host serves the device list and refuses a name outside it', async () => {
  const endpoint = await readEndpoint(await connect(await startAppHost()));
  const page = await openPageSession(endpoint);
  sessions.push(page);
  const path = '/v1/local/device/settings';
  const read = await page.request({ path });
  const change = await page.request({
    method: 'PATCH',
    path,
    body: JSON.stringify({ set: { 'appearance.theme': 'dark' } }),
  });
  expect([read.status, change.status]).toEqual([200, 400]);
  const defaults = {
    'agents.inMenus': {
      value: {},
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'agents.skipSetupPrompt': {
      value: [],
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'agents.trustedBrains': {
      value: {},
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'background.showIcon': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'graph.urlNodesDocked': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'graph.urlNodesFullscreen': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'graph.skillNodesFullscreen': {
      value: true,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'links.trustedComputers': {
      value: [],
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'skills.dockExpanded': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'skills.dockHeight': {
      value: null,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'diagnostics.record': {
      value: true,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'spelling.checkWhileTyping': {
      value: true,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'spelling.languages': {
      value: [],
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'updates.mode': {
      value: 'automatic',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'slides.enabled': {
      value: false,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    'terminal.windowsShell': {
      value: 'automatic',
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
  };
  expect(JSON.parse(read.body)).toEqual({ settings: defaults });
  expect(JSON.parse(change.body)).toMatchObject({ code: 'BAD_REQUEST' });
  const saved = await page.request({
    method: 'PATCH',
    path,
    body: JSON.stringify({ set: { 'diagnostics.record': false } }),
  });
  const reread = await page.request({ path });
  for (const answer of [saved, reread]) {
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).settings['diagnostics.record']).toEqual({
      value: false,
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
  }
  const enabled = await page.request({
    method: 'PATCH',
    path,
    body: JSON.stringify({ set: { 'slides.enabled': true } }),
  });
  expect(enabled.status).toBe(200);
  const after = await page.request({ path });
  expect(after.status).toBe(200);
  expect(JSON.parse(after.body)).toEqual({
    settings: {
      ...defaults,
      'diagnostics.record': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'slides.enabled': {
        value: true,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
}, 40_000);

test('the app host keeps a chosen Windows terminal shell for the next start and refuses a program path', async () => {
  const started = await startAppHost();
  const page = await openPageSession(await readEndpoint(await connect(started)));
  sessions.push(page);
  const path = '/v1/local/device/settings';
  const choose = (shell: string) =>
    page.request({
      method: 'PATCH',
      path,
      body: JSON.stringify({ set: { 'terminal.windowsShell': shell } }),
    });
  expect((await choose('C:\\Tools\\fish.exe')).status).toBe(400);
  expect((await choose('git_bash')).status).toBe(200);
  expect((await choose('C:\\Windows\\System32\\cmd.exe')).status).toBe(400);
  const read = await page.request({ path });
  expect(JSON.parse(read.body).settings['terminal.windowsShell']).toEqual({
    value: 'git_bash',
    source: 'chosen',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
  expect(readSettingsAtStart(started.paths, ['terminal.windowsShell'])).toMatchObject({
    values: { 'terminal.windowsShell': 'git_bash' },
    problems: [],
  });
}, 40_000);

test('the gateway’s brains tool carries the description of a brain on this computer', async () => {
  const wiki = await folderBrain('wiki');
  const started = await startAppHost({ menuDiscoveryReuseMs: 0 });
  const token = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const client = await connectFetchMcpClient(`${started.url}/mcp`, (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        'openknowledge-connection-type': 'cli',
        ...init?.headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }),
  );
  onTestFinished(() => client.close());
  const updated = await client.callTool({
    name: 'brains',
    arguments: {
      brain: basename(wiki.folder),
      op: { kind: 'update', description: 'Tasting notes' },
    },
  });
  expect(updated.isError, JSON.stringify(updated.content)).not.toBe(true);
  await expect
    .poll(
      async () =>
        (await client.listTools()).tools.find((tool) => tool.name === 'brains')?.description,
      { timeout: 15_000 },
    )
    .toContain(`"${basename(wiki.folder)}": Tasting notes`);
}, 40_000);

async function connectBrainAgent(started: Host) {
  const token = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const client = await connectFetchMcpClient(`${started.url}/mcp`, (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        'openknowledge-connection-type': 'cli',
        ...init?.headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }),
  );
  onTestFinished(() => client.close());
  return client;
}

test('a fresh CLI host reports Cloud move refusals to the agent and preserves the local store', async () => {
  const { brainId, folder } = await folderBrain('notes');
  const { stateRoot } = hostHome.paths;
  await markBrainConverting(folder, {
    stateRoot,
    projectUrl: `https://cloud.example.test/projects/${CLOUD_BRAIN_ID}`,
    cloudProjectId: CLOUD_BRAIN_ID,
    attemptId: 'attempt-1',
  });
  const client = await connectBrainAgent(
    await startAppHost({ kind: 'cli', menuDiscoveryReuseMs: 0 }),
  );
  const remove = () =>
    client.callTool({
      name: 'brains',
      arguments: { brain: 'this-device/notes', op: { kind: 'delete' } },
    });

  expect((await remove()).structuredContent).toMatchObject({
    error: { code: 'cloud-move-incomplete', retryable: false },
  });
  const record = conversionRecordPath(stateRoot, folder);
  writeFileSync(record, '{');
  expect((await remove()).structuredContent).toMatchObject({
    error: { code: 'cloud-move-status-unknown', retryable: false },
  });
  rmSync(record);
  expect((await remove()).structuredContent).toMatchObject({
    error: { code: 'cloud-move-incomplete', retryable: false },
  });
  expect(existsSync(join(localBrainsRoot(stateRoot), brainId, 'project.sqlite'))).toBe(true);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# notes\n');
}, 60_000);

test('an agent deletes a brain on this computer through a host the CLI started, which keeps its folder and forgets its settings here', async () => {
  const wiki = await folderBrain('wiki');
  const notes = await folderBrain('notes');
  const settings = thisComputersSettingsFile(hostHome.paths).path;
  mkdirSync(join(settings, '..'), { recursive: true });
  writeFileSync(
    settings,
    `brains:\n  local/${wiki.brainId}:\n    files:\n      showHidden: true\n  local/${notes.brainId}:\n    files:\n      showHidden: true\n`,
  );
  const started = await startAppHost({ kind: 'cli', menuDiscoveryReuseMs: 0 });
  const client = await connectBrainAgent(started);

  const deleted = await client.callTool({
    name: 'brains',
    arguments: { brain: `this-device/${basename(wiki.folder)}`, op: { kind: 'delete' } },
  });

  expect(deleted.structuredContent).toEqual({
    brainId: wiki.brainId,
    folder: { path: wiki.folder, outcome: 'kept' },
  });
  expect(readFileSync(join(wiki.folder, 'note.md'), 'utf8')).toBe('# wiki\n');
  expect(readFileSync(settings, 'utf8')).toBe(
    `brains:\n  local/${notes.brainId}:\n    files:\n      showHidden: true\n`,
  );
}, 60_000);

test('the app gateway lists and serves device settings before brain resolution', async () => {
  const started = await startAppHost();
  const endpoint = await readEndpoint(await connect(started));
  const page = await openPageSession(endpoint);
  sessions.push(page);
  const endpointPath = '/v1/local/device/settings';
  const endpointBefore = await page.request({ path: endpointPath });
  expect(endpointBefore.status).toBe(200);
  const before = LocalDeviceSettingsSchema.parse(JSON.parse(endpointBefore.body));
  const events = await eventStream(await readEndpoint(await connect(started)));
  const token = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const client = await connectFetchMcpClient(`${started.url}/mcp`, (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        'openknowledge-connection-type': 'cli',
        ...init?.headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }),
  );
  onTestFinished(() => client.close());
  const settings = (await client.listTools()).tools.find((tool) => tool.name === 'settings');
  expect(settings?.annotations?.idempotentHint).toBe(false);
  expect(JSON.stringify(settings?.inputSchema)).toContain('get_device');
  expect(JSON.stringify(settings?.inputSchema)).toContain('update_device');
  const read = await client.callTool({
    name: 'settings',
    arguments: { brain: 'missing-brain', op: { kind: 'get_device' } },
  });
  expect(read.isError).not.toBe(true);
  expect(LocalDeviceSettingsSchema.parse(read.structuredContent)).toEqual(before);
  const update = await client.callTool({
    name: 'settings',
    arguments: {
      brain: 'missing-brain',
      op: { kind: 'update_device', set: { 'diagnostics.record': false } },
    },
  });
  expect(update.isError).not.toBe(true);
  expect(update.structuredContent).toMatchObject({
    settings: {
      'diagnostics.record': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  await vi.waitFor(() => expect(events).toContain('settings'), { timeout: 10_000 });
  const endpointAfter = await page.request({ path: endpointPath });
  expect(endpointAfter.status).toBe(200);
  const after = LocalDeviceSettingsSchema.parse(JSON.parse(endpointAfter.body));
  const reread = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'get_device' } },
  });
  expect(LocalDeviceSettingsSchema.parse(reread.structuredContent)).toEqual(after);
}, 40_000);

test('the app gateway keeps invalid and unreadable device changes distinct', async () => {
  const started = await startAppHost();
  const token = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const client = await connectFetchMcpClient(`${started.url}/mcp`, (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        'openknowledge-connection-type': 'cli',
        ...init?.headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }),
  );
  onTestFinished(() => client.close());
  const invalid = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'update_device', set: {}, reset: [] } },
  });
  expect(invalid.isError).toBe(true);
  expect.soft(invalid.structuredContent).toMatchObject({
    error: {
      code: 'invalid-request',
      status: 400,
      message: 'Input validation failed',
      retryable: false,
      data: { issues: expect.any(Array) },
    },
  });
  const settingsFile = join(hostHome.paths.stateRoot, 'settings.yml');
  mkdirSync(hostHome.paths.stateRoot, { recursive: true });
  writeFileSync(settingsFile, 'diagnostics: [');
  const bytesBeforeUnreadable = readFileSync(settingsFile);
  const unreadable = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'update_device', set: { 'diagnostics.record': false } } },
  });
  expect(unreadable.isError).toBe(true);
  expect(unreadable.structuredContent).toMatchObject({
    error: {
      code: 'settings-unreadable',
      status: 409,
      retryable: false,
      data: {
        location: { file: settingsFile, line: 1, column: 15 },
        reasons: ['settings_unreadable'],
      },
    },
  });
  expect(unreadable.content).toEqual([
    { type: 'text', text: JSON.stringify(unreadable.structuredContent) },
  ]);
  expect(readFileSync(settingsFile)).toEqual(bytesBeforeUnreadable);
}, 40_000);

describe('device changes through the app CLI', () => {
  const { runBrainCliProcess } = brainCliSubprocesses('app');

  test('an empty change exits 64 and an unreadable file exits 65 without changing the file', async () => {
    await startAppHost();
    const update = (set: Record<string, boolean>) =>
      runBrainCliProcess(
        hostHome.home,
        [
          'settings',
          'update_device',
          '--json',
          '--args',
          JSON.stringify({ op: { kind: 'update_device', set } }),
        ],
        {
          OPENKNOWLEDGE_CHANNEL: 'cloud',
          OK_NO_BACKGROUND_HOST: '0',
          OK_LOCAL_DEV_PROFILE: hostHome.home,
        },
      );
    const change = { 'diagnostics.record': false };
    const saved = await update(change);
    expect(saved.code, saved.err).toBe(0);
    expect(JSON.parse(saved.out)).toMatchObject({
      settings: {
        'diagnostics.record': {
          value: false,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
    const file = join(hostHome.paths.stateRoot, 'settings.yml');
    const broken = 'diagnostics: [';
    writeFileSync(file, broken);
    const invalid = await update({});
    expect.soft(invalid.code, invalid.err).toBe(64);
    expect
      .soft(JSON.parse(invalid.out))
      .toMatchObject({ error: { code: 'invalid-request', status: 400, retryable: false } });
    expect(readFileSync(file, 'utf8')).toBe(broken);
    const refused = await update(change);
    expect(refused.code, refused.err).toBe(65);
    expect(JSON.parse(refused.out)).toMatchObject({
      error: {
        code: 'settings-unreadable',
        status: 409,
        retryable: false,
        data: { location: { file, line: 1, column: 15 }, reasons: ['settings_unreadable'] },
      },
    });
    expect(readFileSync(file, 'utf8')).toBe(broken);
  }, 120_000);
});

test.each([
  { reading: 'unreadable', yaml: 'diagnostics: [', retains: true, warnings: 1 },
  { reading: 'readable default', yaml: '{}', retains: false, warnings: 0 },
])(
  'folder startup with a $reading Diagnostics choice governs aged log removal',
  async ({ yaml, retains, warnings }) => {
    const folder = initializedFolder('notes', 1);
    mkdirSync(hostHome.paths.stateRoot, { recursive: true });
    const settingsFile = join(hostHome.paths.stateRoot, 'settings.yml');
    writeFileSync(settingsFile, yaml);
    const old = okBrainLogsDir(join(hostHome.home, 'inactive'), hostHome.home);
    mkdirSync(old, { recursive: true });
    const file = join(old, BRAIN_DIAGNOSTIC_FILES.logsCurrent);
    writeFileSync(file, '{}\n');
    const aged = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(file, aged, aged);
    utimesSync(old, aged, aged);
    expect(existsSync(file)).toBe(true);
    const server = spawn(
      process.execPath,
      [CLI_ENTRY, 'start', '--no-open-browser', '--only', 'server', '--port', '0'],
      {
        cwd: folder,
        env: {
          HOME: hostHome.home,
          USERPROFILE: hostHome.home,
          OPENKNOWLEDGE_CHANNEL: 'cloud',
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    servers.push(server);
    let output = '';
    let errors = '';
    server.stdout.on('data', (data) => {
      output += data.toString();
    });
    server.stderr.on('data', (data) => {
      output += data.toString();
      errors += data.toString();
    });
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) throw new Error(output);
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          return url === undefined
            ? false
            : (
                await fetch(`${url}/healthz`, {
                  headers: { 'openknowledge-connection-type': 'cli' },
                })
              ).ok;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    expect(existsSync(file)).toBe(retains);
    expect(
      errors.split('\n').filter((line) => line.includes(settingsFile)),
      errors,
    ).toHaveLength(warnings);
    const origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? '';
    const recorded = join(
      okBrainLogsDir(folder, hostHome.home),
      BRAIN_DIAGNOSTIC_FILES.logsCurrent,
    );
    await emitRecordingMarker(origin, 'recorded-after-folder-start');
    await expect
      .poll(() => (existsSync(recorded) ? readFileSync(recorded, 'utf8') : ''), {
        timeout: 10_000,
      })
      .toContain('recorded-after-folder-start');
  },
  40_000,
);

function diagnosticsEnv(): NodeJS.ProcessEnv {
  return {
    HOME: hostHome.home,
    USERPROFILE: hostHome.home,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    [OK_TEST_STATE_ROOT_ENV]: hostHome.paths.stateRoot,
    OPENKNOWLEDGE_CHANNEL: 'cloud',
    LOG_LEVEL: 'info',
  };
}

async function setRecording(page: PageSession, record: boolean) {
  const saved = await page.request({
    method: 'PATCH',
    path: '/v1/local/device/settings',
    body: JSON.stringify({ set: { 'diagnostics.record': record } }),
  });
  expect(saved.status).toBe(200);
  expect(JSON.parse(saved.body).settings['diagnostics.record'].value).toBe(record);
}

async function emitRecordingMarker(origin: string, message: string) {
  const response = await fetch(`${origin}/v1/local/client-logs/submit`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      'user-agent': message,
    },
    body: JSON.stringify({ entries: [{ level: 'info', message }] }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ accepted: 1 });
}

function observeRecordingDelivery() {
  const answers: { origin: string; record: boolean; status: number }[] = [];
  const send = globalThis.fetch;
  const observe = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname !== '/v1/local/server/diagnostics') return send(input, init);
    const body = await request.clone().json();
    const answer = await send(input, init);
    answers.push({ origin: url.origin, record: body.record, status: answer.status });
    return answer;
  });
  onTestFinished(() => {
    observe.mockRestore();
  });
  return answers;
}

test('a brain the Cloud app starts Off pauses and resumes recording in the same server', async () => {
  const folder = folderWithNote('recording');
  const app = await connect(await startAppHost({ env: diagnosticsEnv() }));
  const page = await openPageSession(await readEndpoint(app));
  sessions.push(page);
  await setRecording(page, false);
  const heldDeliveries: string[] = [];
  const deliveriesHeld = Promise.withResolvers<void>();
  const send = globalThis.fetch;
  const holding = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.pathname === '/v1/local/server/diagnostics') {
      heldDeliveries.push(url.origin);
      await deliveriesHeld.promise;
    }
    return send(input, init);
  });
  onTestFinished(() => {
    deliveriesHeld.resolve();
    holding.mockRestore();
  });
  const reply = readStartBrainServerReply(
    await app.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'recording-window',
      target: { kind: 'folder', folder },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  if (reply.kind !== 'ready') throw new Error(JSON.stringify(reply));
  expect(reply).toMatchObject({ kind: 'ready', outcome: 'started', folder });
  const origin = reply.server.apiOrigin;
  const file = join(okBrainLogsDir(folder, hostHome.home), BRAIN_DIAGNOSTIC_FILES.logsCurrent);
  const recorded = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  const spans = join(okBrainLogsDir(folder, hostHome.home), BRAIN_DIAGNOSTIC_FILES.spansCurrent);
  const timings = () => (existsSync(spans) ? readFileSync(spans, 'utf8') : '');
  await expect.poll(() => heldDeliveries, { timeout: 10000 }).toContain(origin);
  await emitRecordingMarker(origin, 'before-first-enable');
  deliveriesHeld.resolve();
  holding.mockRestore();
  const unauthenticated = await fetch(`${origin}/v1/local/server/diagnostics`, {
    method: 'PUT',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ record: true }),
  });
  expect(unauthenticated.status).toBe(403);
  expect(await unauthenticated.json()).toMatchObject({ code: 'FORBIDDEN' });
  const changes = observeRecordingDelivery();
  for (const [record, message] of [
    [true, 'first-enabled-record'],
    [false, 'while-recording-stopped'],
    [true, 'after-recording-resumed'],
  ] as const) {
    changes.length = 0;
    await setRecording(page, record);
    await expect
      .poll(() => changes, { timeout: 10000 })
      .toContainEqual({ origin, record, status: 200 });
    await emitRecordingMarker(origin, message);
    if (record) {
      await expect.poll(recorded, { timeout: 10000 }).toContain(message);
      await expect.poll(timings, { timeout: 10000 }).toContain(message);
    }
  }
  expect(timings()).toContain('first-enabled-record');
  expect(timings()).not.toContain('before-first-enable');
  expect(timings()).not.toContain('while-recording-stopped');
  expect(recorded()).toContain('first-enabled-record');
  expect(recorded()).not.toContain('before-first-enable');
  expect(recorded()).not.toContain('while-recording-stopped');
  expect(readServerLock(reply.lockDir)).toMatchObject({
    pid: reply.server.pid,
    startedAt: reply.server.startedAt,
  });
}, 120_000);

test('a save made while a running brain’s check is held past its bound reaches that server once the check answers late', async () => {
  const wiki = await folderBrain('late-recording');
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  let pastBound = false;
  const starting = startAppHost({
    brainCheckHelper: STAND_IN_HELPER,
    bound: () => (pastBound ? Promise.resolve() : heldBound()),
    env: {
      ...serverEnv(),
      LOG_LEVEL: 'info',
      [STAND_IN_ENV.name]: wiki.brainId,
      [STAND_IN_ENV.kind]: 'entry',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  (await read.engaged()).release();
  const app = await connect(await starting);
  pastBound = true;
  const value = await readEndpoint(app);
  const page = await openPageSession(value);
  sessions.push(page);
  const reply = readStartBrainServerReply(
    await app.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'late-window',
      target: { kind: 'id', projectId: wiki.brainId },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  if (reply.kind !== 'ready') throw new Error(JSON.stringify(reply));
  expect(reply).toMatchObject({ outcome: 'started', projectId: wiki.brainId });
  const origin = reply.server.apiOrigin;
  const file = join(okBrainLogsDir(wiki.folder, hostHome.home), BRAIN_DIAGNOSTIC_FILES.logsCurrent);
  const recorded = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  await emitRecordingMarker(origin, 'recorded-before-off');
  await expect.poll(recorded, { timeout: 10000 }).toContain('recorded-before-off');
  const held = await read.engaged();
  releases.push(held.release);
  const deliveries = observeRecordingDelivery();
  await setRecording(page, false);
  expect(await thisComputersBrains(value)).toEqual([listedFolder(wiki, { kind: 'unchecked' })]);
  await emitRecordingMarker(origin, 'recorded-while-check-held');
  await expect.poll(recorded, { timeout: 10000 }).toContain('recorded-while-check-held');

  held.release();

  await expect
    .poll(() => deliveries, { timeout: 10000 })
    .toContainEqual({ origin, record: false, status: 200 });
  await emitRecordingMarker(origin, 'after-late-answer');
  pastBound = false;
  read.answerEveryRead();
  await setRecording(page, true);
  await expect
    .poll(() => deliveries, { timeout: 10000 })
    .toContainEqual({ origin, record: true, status: 200 });
  await emitRecordingMarker(origin, 'after-recording-resumed');
  await expect.poll(recorded, { timeout: 10000 }).toContain('after-recording-resumed');
  expect(recorded()).not.toContain('after-late-answer');
  expect(readServerLock(reply.lockDir)).toMatchObject({
    pid: reply.server.pid,
    startedAt: reply.server.startedAt,
  });
}, 120_000);

test('the replacement app host reaches a surviving local brain server', async () => {
  const env = diagnosticsEnv();
  const brain = await createLocalFolderBrain('folder-recording', {
    stateRoot: hostHome.paths.stateRoot,
  });
  const original = await startAppHost({ env });
  const firstClient = await connect(original);
  const firstPage = await openPageSession(await readEndpoint(firstClient));
  sessions.push(firstPage);
  await setRecording(firstPage, false);
  const launched: ChildProcess[] = [];
  const rememberLaunch = (event: unknown) =>
    launched.push((event as { process: ChildProcess }).process);
  const launches = channel('child_process');
  launches.subscribe(rememberLaunch);
  const started = readStartBrainServerReply(
    await firstClient
      .request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: 'folder-window',
        target: { kind: 'folder', folder: brain.contentRoot },
        serverOptions: SERVER_OPTIONS,
      })
      .finally(() => launches.unsubscribe(rememberLaunch)),
  );
  if (started.kind !== 'ready') throw new Error(JSON.stringify(started));
  expect(started.outcome).toBe('started');
  const child = launched.find((launch) => launch.pid === started.server.pid);
  if (!child) throw new Error('The brain did not start in this test.');
  servers.push(child);
  const readBrain = async (marker: string) => {
    const answer = await fetch(`${started.server.apiOrigin}/v1/brains/local/files`, {
      headers: { 'openknowledge-connection-type': 'cli', 'user-agent': marker },
    });
    expect(answer.status).toBe(200);
  };
  await readBrain('folder-read-before-host-replacement');
  await firstPage.close();
  sessions.pop();
  await original.stop('update');
  writeFileSync(join(hostHome.paths.stateRoot, 'settings.yml'), 'diagnostics:\n  record: true\n');
  const deliveries = observeRecordingDelivery();
  const client = await connect(await startAppHost({ env }));
  await expect
    .poll(() => deliveries, { timeout: 10000 })
    .toContainEqual({ origin: started.server.apiOrigin, record: true, status: 200 });
  await readBrain('folder-recorded-after-host-replacement');
  const traces = join(
    okBrainLogsDir(brain.contentRoot, hostHome.home),
    BRAIN_DIAGNOSTIC_FILES.spansCurrent,
  );
  const timings = () => (existsSync(traces) ? readFileSync(traces, 'utf8') : '');
  await expect
    .poll(timings, { timeout: 10000 })
    .toContain('folder-recorded-after-host-replacement');
  expect(timings()).not.toContain('folder-read-before-host-replacement');
  const reused = readStartBrainServerReply(
    await client.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'folder-reopened',
      target: { kind: 'folder', folder: brain.contentRoot },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  expect(reused).toMatchObject({
    outcome: 'reused',
    server: { pid: started.server.pid, startedAt: started.server.startedAt },
  });
}, 120_000);

test('adoption leaves a terminal brain recording its startup choice', async () => {
  const env = diagnosticsEnv();
  const terminalFolder = initializedFolder('terminal-recording', 1);
  const terminal = spawn(
    process.execPath,
    [CLI_ENTRY, 'start', '--no-open-browser', '--only', 'server', '--port', '0'],
    {
      env,
      cwd: terminalFolder,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  servers.push(terminal);
  let output = '';
  terminal.stdout.on('data', (bytes) => {
    output += bytes.toString();
  });
  terminal.stderr.on('data', (bytes) => {
    output += bytes.toString();
  });
  await expect
    .poll(
      () => {
        if (terminal.exitCode !== null) throw new Error(output);
        return output.includes('The import passed its check');
      },
      { timeout: 30000 },
    )
    .toBe(true);
  const client = await connect(await startAppHost({ env }));
  const page = await openPageSession(await readEndpoint(client));
  sessions.push(page);
  const deliveries = observeRecordingDelivery();
  const adopted = readStartBrainServerReply(
    await client.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId: 'terminal-window',
      target: { kind: 'folder', folder: terminalFolder },
      serverOptions: SERVER_OPTIONS,
    }),
  );
  if (adopted.kind !== 'ready') throw new Error(JSON.stringify(adopted));
  expect(adopted).toMatchObject({ outcome: 'reused', server: { pid: terminal.pid } });
  await setRecording(page, false);
  await expect
    .poll(() => deliveries, { timeout: 10000 })
    .toContainEqual({ origin: adopted.server.apiOrigin, record: false, status: 404 });
  await emitRecordingMarker(adopted.server.apiOrigin, 'terminal-still-recording-after-adoption');
  const historical = join(
    okBrainLogsDir(terminalFolder, hostHome.home),
    BRAIN_DIAGNOSTIC_FILES.logsCurrent,
  );
  await expect
    .poll(
      () =>
        existsSync(historical) &&
        readFileSync(historical, 'utf8').includes('terminal-still-recording-after-adoption'),
      { timeout: 10000 },
    )
    .toBe(true);
}, 120_000);
