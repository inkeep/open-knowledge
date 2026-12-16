import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { localBrainDirectory } from '@inkeep/openknowledge-core/brain-discovery';
import {
  backgroundHostPaths,
  type ControlClient,
  connectControlSocket,
  DELETE_LOCAL_BRAIN_REQUEST,
  LOCATE_BRAIN_REQUEST,
  OK_TEST_STATE_ROOT_ENV,
  readLocateBrainReply,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
  type StartBrainServerReply,
  TRASH_BRAIN_FOLDER_ASK,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { BrainDeletionSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { initContent, isProcessAlive, readServerLock } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { parse } from 'yaml';
import {
  createHostHome,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';

const SHELL = resolve(import.meta.dirname, '../../../dist/public');
const SERVER_OPTIONS = { reactShellDistDir: SHELL, terminalAuthAvailable: false } as const;

let hostHome: HostHome;
let hosts: HostProcess[];
let lockDirs: string[];
let clients: ControlClient[];
let releases: (() => void)[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
  lockDirs = [];
  clients = [];
  releases = [];
});

afterEach(async () => {
  for (const release of releases) release();
  for (const client of clients) client.close();
  try {
    await stopHostAndServers(hostHome.paths, lockDirs);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

interface TrashAsk {
  readonly requestId: string;
  readonly folder: string;
  answer(reply: unknown): void;
}

interface App {
  readonly client: ControlClient;
  nextTrashAsk(deleting: Promise<unknown>): Promise<TrashAsk>;
}

const channels = ['cloud', 'stable'] as const;

async function startAppHost(channel: (typeof channels)[number] = 'cloud'): Promise<void> {
  hostHome = {
    ...hostHome,
    paths: backgroundHostPaths(DESKTOP_PRODUCTS[channel], hostHome.home),
    env: {
      ...hostHome.env,
      [OK_TEST_STATE_ROOT_ENV]: undefined,
      OPENKNOWLEDGE_CHANNEL: channel,
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
    },
  };
  const host = startHostProcess(hostHome, ['--port', '0', '--host-kind', 'app']);
  hosts.push(host);
  const { control } = await host.confirmed();
  control.close();
}

async function connectApp(): Promise<App> {
  const client = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(client);
  const asks: TrashAsk[] = [];
  const takers: ((ask: TrashAsk) => void)[] = [];
  client.answer((kind, params) => {
    if (kind !== TRASH_BRAIN_FOLDER_ASK) return null;
    const { promise, resolve: answer } = Promise.withResolvers<unknown>();
    const ask: TrashAsk = {
      requestId: String(params.requestId),
      folder: String(params.folder),
      answer,
    };
    const taker = takers.shift();
    if (taker === undefined) asks.push(ask);
    else taker(ask);
    return promise;
  });
  return {
    client,
    nextTrashAsk: (deleting) => {
      const ask = asks.shift();
      if (ask !== undefined) return Promise.resolve(ask);
      return Promise.race([
        new Promise<TrashAsk>((resolve) => takers.push(resolve)),
        deleting.then((answer) => {
          throw new Error(
            `the delete answered before asking for the Trash: ${JSON.stringify(answer)}`,
          );
        }),
      ]);
    },
  };
}

function noteFolder(name: string, parent: string): string {
  const folder = join(parent, name);
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  try {
    initContent(folder);
  } finally {
    vi.unstubAllEnvs();
  }
  return realpathSync.native(folder);
}

async function startById(app: App, brainId: string, waiterId: string) {
  return readStartBrainServerReply(
    await app.client.request(START_BRAIN_SERVER_REQUEST, {
      mode: 'start-or-reuse',
      waiterId,
      target: { kind: 'id', projectId: brainId },
      serverOptions: SERVER_OPTIONS,
    }),
  );
}

function served(reply: StartBrainServerReply): Extract<StartBrainServerReply, { kind: 'ready' }> {
  if (reply.kind !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(reply)}`);
  lockDirs.push(reply.lockDir);
  return reply;
}

async function openedBrain(app: App, name: string, parent = hostHome.home) {
  const folder = noteFolder(name, parent);
  const ready = served(
    readStartBrainServerReply(
      await app.client.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: `open-${name}`,
        target: { kind: 'folder', folder },
        serverOptions: SERVER_OPTIONS,
      }),
    ),
  );
  const config = await fetch(`${ready.server.apiOrigin}/v1/brains/local/bootstrap`);
  const { projectId } = (await config.json()) as { projectId: string };
  return { brainId: projectId, folder, ready };
}

async function deleteBrain(app: App, brainId: string, folder: 'trash' | 'keep', requestId = 'r1') {
  return BrainDeletionSchema.parse(
    await app.client.request(DELETE_LOCAL_BRAIN_REQUEST, {
      brainId,
      moveFolderToTrash: folder === 'trash',
      requestId,
    }),
  );
}

function storeOf(brainId: string): string {
  return localBrainDirectory(hostHome.paths.stateRoot, brainId);
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return;
    if (entry.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
      return;
    }
    files[relative(root, path)] = createHash('sha256').update(readFileSync(path)).digest('hex');
  };
  walk(root);
  return files;
}

function claimsOf(brainId: string): string[] {
  const claims = join(storeOf(brainId), '..', '.aliases');
  if (!existsSync(claims)) return [];
  return readdirSync(claims).filter(
    (name) => readFileSync(join(claims, name), 'utf8').trim() === brainId,
  );
}

test.each(channels)(
  '%s: a brain deleted with its folder left is gone from this computer: its server stopped, its store, names and settings removed, and its folder as it was',
  async (channel) => {
    await startAppHost(channel);
    const app = await connectApp();
    const { brainId, folder, ready } = await openedBrain(app, 'notes');
    const other = await openedBrain(app, 'other');
    const settings = thisComputersSettingsFile(hostHome.paths).path;
    mkdirSync(join(settings, '..'), { recursive: true });
    writeFileSync(
      settings,
      `brains:\n  local/${brainId}:\n    files:\n      showHidden: true\n  local/${other.brainId}:\n    files:\n      showHidden: true\n`,
    );
    expect(claimsOf(brainId)).not.toEqual([]);
    const command = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'cli',
      version: 'test',
    });
    clients.push(command);
    await expect(
      command.request(DELETE_LOCAL_BRAIN_REQUEST, {
        brainId,
        moveFolderToTrash: false,
        requestId: 'cli',
      }),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(existsSync(storeOf(brainId))).toBe(true);

    expect(await deleteBrain(app, brainId, 'keep')).toEqual({
      kind: 'deleted',
      folder: { path: folder, outcome: 'kept' },
    });

    expect(isProcessAlive(ready.server.pid)).toBe(false);
    expect(readServerLock(ready.lockDir)).toBeNull();
    expect(existsSync(storeOf(brainId))).toBe(false);
    expect(claimsOf(brainId)).toEqual([]);
    expect(readFileSync(join(folder, 'hello.md'), 'utf8')).toBe('# Hello\n');
    expect(Object.keys(parse(readFileSync(settings, 'utf8')).brains)).toEqual([
      `local/${other.brainId}`,
    ]);
    expect(
      readLocateBrainReply(await app.client.request(LOCATE_BRAIN_REQUEST, { projectId: brainId })),
    ).toEqual({ kind: 'not-found' });
    expect(await startById(app, brainId, 'after')).toMatchObject({
      kind: 'failed',
      failure: { kind: 'project-not-found' },
    });
    expect(await deleteBrain(app, brainId, 'keep', 'r2')).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'not-on-this-computer' },
    });
    expect(existsSync(storeOf(other.brainId))).toBe(true);
    expect(isProcessAlive(other.ready.server.pid)).toBe(true);
  },
  120_000,
);

test.each(channels)(
  '%s: a brain whose folder the app moves to the Trash is answered stopping to every start until it is gone, and is then deleted',
  async (channel) => {
    await startAppHost(channel);
    const app = await connectApp();
    const window = await connectApp();
    const { brainId, folder } = await openedBrain(app, 'notes');
    const trash = join(hostHome.home, 'Trash');
    mkdirSync(trash);

    const deleting = deleteBrain(app, brainId, 'trash', 'move-request');
    const ask = await app.nextTrashAsk(deleting);
    expect({ requestId: ask.requestId, folder: ask.folder }).toEqual({
      requestId: 'move-request',
      folder,
    });
    renameSync(folder, join(trash, basename(folder)));
    expect(await startById(window, brainId, 'while-moved')).toMatchObject({
      kind: 'failed',
      failure: { kind: 'older-server-stopping' },
    });
    expect(await deleteBrain(window, brainId, 'keep', 'second')).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'busy' },
    });
    ask.answer({ ok: true });

    expect(await deleting).toEqual({
      kind: 'deleted',
      folder: { path: folder, outcome: 'moved_to_trash' },
    });
    expect(existsSync(storeOf(brainId))).toBe(false);
    expect(readFileSync(join(trash, basename(folder), 'hello.md'), 'utf8')).toBe('# Hello\n');
  },
  120_000,
);

test.each(channels)(
  '%s: a Trash that refuses leaves the brain’s store byte for byte as it was, ends the hold, and the brain opens at the next try',
  async (channel) => {
    await startAppHost(channel);
    const app = await connectApp();
    const window = await connectApp();
    const { brainId, folder } = await openedBrain(app, 'notes');

    const deleting = deleteBrain(app, brainId, 'trash');
    const ask = await app.nextTrashAsk(deleting);
    const store = snapshot(join(storeOf(brainId), '..'));
    expect(await startById(window, brainId, 'during')).toMatchObject({
      kind: 'failed',
      failure: { kind: 'older-server-stopping' },
    });
    expect(
      readStartBrainServerReply(
        await window.client.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: 'by-folder',
          target: { kind: 'folder', folder },
          serverOptions: SERVER_OPTIONS,
        }),
      ),
    ).toMatchObject({ kind: 'failed', failure: { kind: 'older-server-stopping' } });
    ask.answer({ ok: false, reason: 'permission-denied', detail: 'The folder is in use.' });

    expect(await deleting).toEqual({
      kind: 'refused',
      refusal: {
        reason: 'trash-refused',
        trash: 'permission-denied',
        detail: 'The folder is in use.',
        message: expect.any(String),
      },
    });
    expect(snapshot(join(storeOf(brainId), '..'))).toEqual(store);
    expect(existsSync(join(folder, 'hello.md'))).toBe(true);
    served(await startById(window, brainId, 'after'));
  },
  120_000,
);

async function stopAtTrash(app: App, parent = hostHome.home) {
  const { brainId, folder } = await openedBrain(app, 'notes', parent);
  const offered: string[] = [];
  app.client.answer((kind, params) => {
    if (kind !== TRASH_BRAIN_FOLDER_ASK) return null;
    offered.push(String(params.folder));
    return { ok: false, reason: 'permission-denied', detail: 'Keep the folder.' };
  });
  expect(await deleteBrain(app, brainId, 'trash', 'original')).toMatchObject({
    kind: 'refused',
    refusal: { reason: 'trash-refused' },
  });
  expect(offered).toEqual([folder]);
  return { brainId, folder, offered };
}

test.each(
  channels.flatMap((channel) => ['inside', 'outside'].map((location) => ({ channel, location }))),
)(
  '$channel: a replacement $location the state folder is never offered to the Trash',
  async ({ channel, location }) => {
    await startAppHost(channel);
    const app = await connectApp();
    const parent = location === 'inside' ? hostHome.paths.stateRoot : hostHome.home;
    const { brainId, folder, offered } = await stopAtTrash(app, parent);

    const original = `${folder}-original`;
    renameSync(folder, original);
    mkdirSync(folder);
    writeFileSync(join(folder, 'replacement.md'), '# Other notes\n');
    const store = snapshot(storeOf(brainId));

    const reply = await deleteBrain(app, brainId, 'trash', 'replacement');
    expect(offered).toEqual([folder]);
    expect(reply).toEqual({
      kind: 'refused',
      refusal: { reason: 'folder-not-confirmed', finding: 'changed', message: expect.any(String) },
    });
    expect(snapshot(storeOf(brainId))).toEqual(store);
    expect(readFileSync(join(original, 'hello.md'), 'utf8')).toBe('# Hello\n');
    expect(readFileSync(join(folder, 'replacement.md'), 'utf8')).toBe('# Other notes\n');
  },
  120_000,
);

test.each(
  channels.flatMap((channel) =>
    ['cannot-tell', 'same-without-second-part'].map((directoryIdentity) => ({
      channel,
      directoryIdentity,
    })),
  ),
)(
  '$channel: $directoryIdentity leaves the brain and folder intact and reports an uncertain identity',
  async ({ channel, directoryIdentity }) => {
    await startAppHost(channel);
    const app = await connectApp();
    const { brainId, folder, offered } = await stopAtTrash(app);

    const store = storeOf(brainId);
    {
      using db = new DatabaseSync(join(store, 'project.sqlite'));
      if (directoryIdentity === 'cannot-tell') {
        db.exec('DELETE FROM local_import_files; DELETE FROM local_import_manifests');
      } else {
        db.exec(
          process.platform === 'win32'
            ? "UPDATE local_import_manifests SET root_device = '0'"
            : 'UPDATE local_import_manifests SET root_volume_uuid = NULL, root_birth_ns = NULL',
        );
      }
    }
    expect(
      readLocateBrainReply(await app.client.request(LOCATE_BRAIN_REQUEST, { projectId: brainId })),
    ).toEqual({ kind: 'folder', folder });
    const contents = snapshot(folder);
    const stored = snapshot(store);
    const reply = await deleteBrain(app, brainId, 'trash', 'unconfirmed');
    expect(offered).toEqual([folder]);
    expect(reply).toEqual({
      kind: 'refused',
      refusal: {
        reason: 'folder-not-confirmed',
        finding: 'cannot-tell',
        message: expect.any(String),
      },
    });
    expect(snapshot(folder)).toEqual(contents);
    expect(snapshot(store)).toEqual(stored);
    const deletions = readFileSync(hostHome.paths.logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"event":"local-brain.delete"'))
      .map((line) => JSON.parse(line));
    expect(deletions).toContainEqual(
      expect.objectContaining({ brainId, reason: 'folder-not-confirmed', directoryIdentity }),
    );
  },
  120_000,
);

test('when the app goes away before the Trash answers, the hold ends and nothing is deleted', async () => {
  await startAppHost();
  const app = await connectApp();
  const window = await connectApp();
  const { brainId } = await openedBrain(app, 'notes');

  const deleting = deleteBrain(app, brainId, 'trash');
  await app.nextTrashAsk(deleting);
  const store = snapshot(join(storeOf(brainId), '..'));
  app.client.close();

  await expect(deleting).rejects.toThrow();
  await expect
    .poll(
      () => {
        const hold = FolderLock.holdBrain({
          projectId: brainId,
          stateDir: hostHome.paths.stateRoot,
        });
        if (!('release' in hold)) return 'held';
        hold.release();
        return 'free';
      },
      { timeout: 30_000 },
    )
    .toBe('free');
  expect(snapshot(join(storeOf(brainId), '..'))).toEqual(store);
  served(await startById(window, brainId, 'after'));
}, 120_000);

test.each(channels)(
  '%s: a deletion that fails before it takes effect, after its folder went to the Trash, leaves the brain listed, and a second delete finishes it',
  async (channel) => {
    await startAppHost(channel);
    const app = await connectApp();
    const { brainId, folder } = await openedBrain(app, 'notes');
    const trash = join(hostHome.home, 'Trash');
    mkdirSync(trash);

    const deleting = deleteBrain(app, brainId, 'trash');
    const ask = await app.nextTrashAsk(deleting);
    const folderLock = FolderLock.acquire({
      folder: ask.folder,
      stateDir: hostHome.paths.stateRoot,
    });
    onTestFinished(() => folderLock.release());
    renameSync(ask.folder, join(trash, basename(ask.folder)));
    ask.answer({ ok: true });

    expect(await deleting).toEqual({
      kind: 'refused',
      refusal: {
        reason: 'not-deleted',
        folder: { path: folder, outcome: 'moved_to_trash' },
        message: expect.stringContaining(`${folder} was moved to the Trash`),
      },
    });
    expect(existsSync(storeOf(brainId))).toBe(true);
    expect(
      readLocateBrainReply(await app.client.request(LOCATE_BRAIN_REQUEST, { projectId: brainId })),
    ).toEqual({ kind: 'folder', folder });

    folderLock.release();
    expect(await deleteBrain(app, brainId, 'trash', 'again')).toEqual({
      kind: 'deleted',
      folder: { path: folder, outcome: 'already_gone' },
    });
    expect(existsSync(storeOf(brainId))).toBe(false);
  },
  120_000,
);

test('a Git operation in the brain’s folder keeps its server from stopping, so the delete is refused with that cause and changes nothing', async () => {
  await startAppHost();
  const app = await connectApp();
  const { brainId, folder, ready } = await openedBrain(app, 'notes');
  mkdirSync(join(folder, '.git', 'rebase-merge'), { recursive: true });
  writeFileSync(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  expect(await deleteBrain(app, brainId, 'keep')).toEqual({
    kind: 'refused',
    refusal: { reason: 'not-stopped', cause: 'git-operation', message: expect.any(String) },
  });
  expect(isProcessAlive(ready.server.pid)).toBe(true);
  expect(existsSync(storeOf(brainId))).toBe(true);

  rmSync(join(folder, '.git', 'rebase-merge'), { recursive: true });
  expect(await deleteBrain(app, brainId, 'keep', 'again')).toEqual({
    kind: 'deleted',
    folder: { path: folder, outcome: 'kept' },
  });
}, 120_000);

test('a server whose stop could not save everything keeps the brain: the delete is refused with what the stop reported, its store stays, the hold ends, and the brain opens at the next try', async () => {
  await startAppHost();
  const app = await connectApp();
  const { brainId, folder, ready } = await openedBrain(app, 'notes');
  const squatter = join(ready.lockDir, 'removed-docs.json.tmp');
  mkdirSync(squatter);
  const record = readFileSync(join(storeOf(brainId), 'local.json'), 'utf8');

  expect(await deleteBrain(app, brainId, 'keep')).toEqual({
    kind: 'refused',
    refusal: {
      reason: 'not-stopped',
      cause: null,
      message: expect.stringContaining('removed-docs.json.tmp'),
    },
  });
  expect(existsSync(join(storeOf(brainId), 'project.sqlite'))).toBe(true);
  expect(readFileSync(join(storeOf(brainId), 'local.json'), 'utf8')).toBe(record);
  expect(readFileSync(join(folder, 'hello.md'), 'utf8')).toBe('# Hello\n');
  const hold = FolderLock.holdBrain({ projectId: brainId, stateDir: hostHome.paths.stateRoot });
  if (!('release' in hold)) throw new Error(`the brain is still held: ${JSON.stringify(hold)}`);
  hold.release();

  rmSync(squatter, { recursive: true });
  served(await startById(app, brainId, 'after'));
}, 120_000);

test('a brain something else holds open is not deleted, and a brain whose folder is no longer its own keeps its folder and its store', async () => {
  await startAppHost();
  const app = await connectApp();
  const held = await createLocalFolderBrain('held', { stateRoot: hostHome.paths.stateRoot });
  const changed = await createLocalFolderBrain('changed', { stateRoot: hostHome.paths.stateRoot });
  const hold = FolderLock.holdBrain({
    projectId: held.projectId,
    stateDir: hostHome.paths.stateRoot,
  });
  if (!('release' in hold))
    throw new Error(`the test could not hold the brain: ${JSON.stringify(hold)}`);
  releases.push(hold.release);
  const heldStore = snapshot(storeOf(held.projectId));

  expect(await deleteBrain(app, held.projectId, 'keep')).toEqual({
    kind: 'refused',
    refusal: { reason: 'not-stopped', cause: null, message: expect.any(String) },
  });
  expect(snapshot(storeOf(held.projectId))).toEqual(heldStore);

  renameSync(changed.contentRoot, `${changed.contentRoot}-elsewhere`);
  mkdirSync(changed.contentRoot);
  writeFileSync(join(changed.contentRoot, 'clone.md'), '# A fresh clone\n');
  expect(await deleteBrain(app, changed.projectId, 'trash')).toEqual({
    kind: 'refused',
    refusal: { reason: 'folder-not-confirmed', finding: 'changed', message: expect.any(String) },
  });
  expect(existsSync(storeOf(changed.projectId))).toBe(true);
  expect(readdirSync(changed.contentRoot)).toEqual(['clone.md']);

  hold.release();
  expect(await deleteBrain(app, held.projectId, 'keep', 'again')).toEqual({
    kind: 'deleted',
    folder: { path: held.contentRoot, outcome: 'kept' },
  });
}, 120_000);
