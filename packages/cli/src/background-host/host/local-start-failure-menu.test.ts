import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type ControlClient,
  connectControlSocket,
  type MenuBarReply,
  type MenuBrainItem,
  type MenuView,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { acquireServerLock, readServerLock, retireLocalServer } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { brainCliSubprocesses } from '../../brain/subprocess.test-helper.ts';
import { type HeldProcess, startIdleProcess } from '../testing/answering-holder.test-helper.ts';
import { caseTimeLeft } from '../testing/case-time.test-helper.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../testing/local-folder-brain.test-helper.ts';

const { runBrainCliProcess } = brainCliSubprocesses();

const READY = 'Ready';
const RAW_EXIT_CODE = /\bcode \d+\b/;
const posixPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let closers: (() => Promise<unknown>)[];
let holders: HeldProcess[];
let modes: [string, number][];
let timeLeft: (reservedMs?: number) => number;

beforeEach(({ task }) => {
  timeLeft = caseTimeLeft(task.timeout);
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  hosts = [];
  clients = [];
  closers = [];
  holders = [];
  modes = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const [path, mode] of modes) chmodSync(path, mode);
  for (const client of clients) client.close();
  for (const close of closers) await close().catch(() => undefined);
  for (const holder of holders) await holder.stop();
  try {
    await stopHostAndServers(hostHome.paths);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const stateDir = () => join(hostHome.home, DESKTOP_PRODUCTS.cloud.userHomeDirName);
const brainsRoot = () => join(stateDir(), 'brains');

function lockOut(path: string) {
  modes.push([path, statSync(path).mode & 0o777]);
  chmodSync(path, 0o000);
}

async function createLocalBrain(name: string) {
  return createLocalFolderBrain(name, { stateRoot: stateDir() });
}

function folderOf(name: string): string {
  const folder = join(hostHome.home, 'Documents', name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'hello.md'), '# Hello\n\nA note.\n');
  return folder;
}

type Target = { readonly kind: 'folder'; readonly folder: string };

async function runHost(env: Record<string, string> = {}) {
  const host = startHostProcess({ ...hostHome, env: { ...hostHome.env, ...env } }, [
    '--port',
    String(await freePort()),
  ]);
  hosts.push(host);
  const { control } = await host.confirmed(60_000);
  clients.push(control);
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  const start = async (target: Target, waiterId: string = randomUUID()) =>
    readStartBrainServerReply(
      await app.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId,
        target,
        serverOptions: { terminalAuthAvailable: false },
      }),
    );
  const openThenStop = async (target: Target, name: string) => {
    const opened = await start(target);
    if (opened.kind !== 'ready') throw new Error(`${name} did not open: ${JSON.stringify(opened)}`);
    expect(await control.request('stop-project', { name })).toMatchObject({ kind: 'stopped' });
    return opened.lockDir;
  };
  const menu = async () => ({
    view: (await control.request('menu-view', {})) as MenuView,
    layout: ((await control.request('menu-bar', {})) as MenuBarReply).layout,
  });
  const menuListing = (...names: readonly string[]) =>
    vi.waitFor(
      async () => {
        const read = await menu();
        for (const name of names) brainRows(read, name);
        return read;
      },
      { timeout: timeLeft() },
    );
  return { app, control, start, openThenStop, menu, menuListing };
}

function psListing(name: string) {
  return vi.waitFor(
    async () => {
      const ps = await runBrainCliProcess(hostHome.home, ['ps']);
      expect(ps.out).toMatch(new RegExp(`^\\s*${name}\\b`, 'm'));
      return ps;
    },
    { timeout: timeLeft() },
  );
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

function brainRows(menu: { view: MenuView; layout: MenuBarReply['layout'] }, name: string) {
  const row = menu.view.local.find((entry) => entry.name === name);
  const items = [...menu.layout.items, ...menu.layout.submenus.projects].filter(
    (item): item is MenuBrainItem => item.kind === 'project' && item.name === name,
  );
  expect(row, `${name} is listed in the host's menu view`).toBeDefined();
  expect(items.length, `${name} has a row in the host's menu layout`).toBeGreaterThan(0);
  return { row, items };
}

function expectNeedsAttention(
  menu: { view: MenuView; layout: MenuBarReply['layout'] },
  name: string,
) {
  const { row, items } = brainRows(menu, name);
  expect({
    viewStatus: row?.status,
    layoutStatuses: items.map((item) => item.status),
  }).toEqual({
    viewStatus: expect.not.stringMatching(/^(Ready|Running)$/),
    layoutStatuses: items.map(() => row?.status),
  });
  return { row, items };
}

function expectReady(menu: { view: MenuView; layout: MenuBarReply['layout'] }, name: string) {
  const { row, items } = brainRows(menu, name);
  expect({
    viewStatus: row?.status,
    layoutStatuses: items.map((item) => item.status),
  }).toEqual({
    viewStatus: READY,
    layoutStatuses: items.map(() => ''),
  });
}

test.skipIf(!posixPermissions)(
  "a folder brain refused because its local identity file cannot be read needs attention in the host's menu, with the refusal's own message",
  async () => {
    const rig = await runHost();
    const folder = folderOf('field-notes');
    const lockDir = await rig.openThenStop({ kind: 'folder', folder }, 'field-notes');
    lockOut(join(lockDir, 'principal.json'));

    const refused = await rig.start({ kind: 'folder', folder });
    expect(refused).toMatchObject({ kind: 'failed', failure: { kind: 'project-open-refused' } });
    const message = refused.kind === 'failed' ? refused.failure.message : '';
    expect(message).toContain('principal.json');

    const { row } = expectNeedsAttention(await rig.menuListing('field-notes'), 'field-notes');
    expect(strings(row).some((text) => text.includes(message))).toBe(true);
  },
  120_000,
);

test.skipIf(!posixPermissions)(
  'ok ps lists a local brain whose start was refused, with the refusal message',
  async () => {
    const rig = await runHost();
    const folder = folderOf('field-notes');
    const lockDir = await rig.openThenStop({ kind: 'folder', folder }, 'field-notes');
    lockOut(join(lockDir, 'principal.json'));
    const refused = await rig.start({ kind: 'folder', folder });
    expect(refused).toMatchObject({ kind: 'failed', failure: { kind: 'project-open-refused' } });
    const message = refused.kind === 'failed' ? refused.failure.message : '';

    const ps = await psListing('field-notes');
    expect(ps).toMatchObject({ code: 0, err: '' });
    expect(ps.out).toContain('Background process   running');
    expect(ps.out).toContain(message);
  },
  120_000,
);

test.skipIf(!posixPermissions)(
  'a folder brain whose server cannot be launched needs attention',
  async () => {
    const rig = await runHost();
    const folder = folderOf('field-notes');
    await rig.openThenStop({ kind: 'folder', folder }, 'field-notes');
    lockOut(folder);

    expect(await rig.start({ kind: 'folder', folder })).toMatchObject({
      kind: 'failed',
      failure: { kind: 'spawn-error', code: 'EACCES' },
    });

    expectNeedsAttention(await rig.menuListing('field-notes'), 'field-notes');
  },
  120_000,
);

test('a local brain whose server exits before it is ready needs attention after the first and the second exit, and neither the menu nor ok ps shows the exit code', async () => {
  const notes = await createLocalBrain('notes');
  const rig = await runHost();
  await rig.openThenStop({ kind: 'folder', folder: notes.contentRoot }, 'notes');
  const db = new DatabaseSync(join(brainsRoot(), notes.projectId, 'project.sqlite'));
  try {
    db.exec('DROP TABLE local_byte_journal');
  } finally {
    db.close();
  }

  for (const attempt of ['first', 'second']) {
    expect(await rig.start({ kind: 'folder', folder: notes.contentRoot }), attempt).toMatchObject({
      kind: 'failed',
      failure: { kind: 'start-timeout', exited: true, exitCode: 1 },
    });
    const { row, items } = expectNeedsAttention(await rig.menuListing('notes'), 'notes');
    expect(
      strings([row, items]).filter((text) => RAW_EXIT_CODE.test(text)),
      attempt,
    ).toEqual([]);
  }

  const ps = await psListing('notes');
  expect(ps).toMatchObject({ code: 0, err: '' });
  expect(ps.out).not.toMatch(RAW_EXIT_CODE);
}, 120_000);

test('a local brain whose server does not become ready in time needs attention', async () => {
  const notes = await createLocalBrain('notes');
  const rig = await runHost({ OK_SPAWN_STARTUP_TIMEOUT_MS: '1', OK_SPAWN_BIND_TIMEOUT_MS: '1' });

  expect(await rig.start({ kind: 'folder', folder: notes.contentRoot })).toMatchObject({
    kind: 'failed',
    failure: { kind: 'start-timeout', exited: false },
  });

  expectNeedsAttention(await rig.menuListing('notes'), 'notes');
}, 120_000);

test("a local brain another channel's app is serving needs attention", async () => {
  const notes = await createLocalBrain('notes');
  const rig = await runHost();
  await rig.openThenStop({ kind: 'folder', folder: notes.contentRoot }, 'notes');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('HOME', hostHome.home);
  try {
    const stable = await startFolderBrainHost(notes, {
      stateRoot: join(hostHome.home, '.openknowledge'),
    });
    closers.push(stable.close);
  } finally {
    vi.unstubAllEnvs();
  }

  expect(await rig.start({ kind: 'folder', folder: notes.contentRoot })).toMatchObject({
    kind: 'failed',
    failure: { kind: 'other-channel-holder', holderChannel: 'stable' },
  });

  expectNeedsAttention(await rig.menuListing('notes'), 'notes');
}, 120_000);

test('a local brain whose server lock is held by a process that does not answer needs attention', async () => {
  const notes = await createLocalBrain('notes');
  const rig = await runHost();
  const lockDir = await rig.openThenStop({ kind: 'folder', folder: notes.contentRoot }, 'notes');
  const holder = startIdleProcess();
  holders.push(holder);
  const port = await freePort();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    const path = acquireServerLock(lockDir, {
      port,
      url: `http://127.0.0.1:${port}`,
      worktreeRoot: notes.contentRoot,
    });
    const lock = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...lock, pid: holder.pid, processStart: undefined }));
  } finally {
    vi.unstubAllEnvs();
  }
  expect(readServerLock(lockDir)?.pid).toBe(holder.pid);

  expect(await rig.start({ kind: 'folder', folder: notes.contentRoot })).toMatchObject({
    kind: 'failed',
    failure: { kind: 'stale-lock-holder', holderPid: holder.pid },
  });

  expectNeedsAttention(await rig.menuListing('notes'), 'notes');
}, 120_000);

test('brains that can open keep showing Ready: never started, stopped by the user, start canceled, and exited cleanly after ready', async () => {
  await createLocalBrain('never-started');
  const userStopped = await createLocalBrain('user-stopped');
  const canceled = await createLocalBrain('canceled');
  const retired = await createLocalBrain('retired');
  const rig = await runHost();
  await rig.openThenStop({ kind: 'folder', folder: userStopped.contentRoot }, 'user-stopped');

  const waiterId = randomUUID();
  const canceling = rig.start({ kind: 'folder', folder: canceled.contentRoot }, waiterId);
  expect(await rig.app.request('cancel-project-server-start', { waiterId })).toEqual({
    kind: 'canceling',
  });
  expect(await canceling).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });

  expect(await rig.start({ kind: 'folder', folder: retired.contentRoot })).toMatchObject({
    kind: 'ready',
  });
  const retiredLock = retired.lockDir;
  expect(
    await retireLocalServer(
      retiredLock,
      {
        readLock: readServerLock,
        readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
        removeFile: (path) => rmSync(path, { force: true }),
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5_000) }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: Date.now,
      },
      { timeoutMs: 15_000 },
    ),
  ).toMatchObject({ kind: 'retired', clean: true });
  await expect
    .poll(
      async () => (await rig.menu()).view.local.find((row) => row.name === 'retired')?.serving,
      { timeout: 15_000 },
    )
    .toBe('stopped');

  const ready = ['never-started', 'user-stopped', 'canceled', 'retired'];
  const menu = await rig.menuListing(...ready);
  for (const name of ready) expectReady(menu, name);
}, 120_000);

test.skipIf(!posixPermissions)(
  'the next start attempt clears the flag: once the identity file is readable again the brain opens with no status line',
  async () => {
    const rig = await runHost();
    const folder = folderOf('field-notes');
    const lockDir = await rig.openThenStop({ kind: 'folder', folder }, 'field-notes');
    const principal = join(lockDir, 'principal.json');
    const mode = statSync(principal).mode & 0o777;
    chmodSync(principal, 0o000);
    try {
      expect(await rig.start({ kind: 'folder', folder })).toMatchObject({
        kind: 'failed',
        failure: { kind: 'project-open-refused' },
      });
    } finally {
      chmodSync(principal, mode);
    }

    expect(await rig.start({ kind: 'folder', folder })).toMatchObject({ kind: 'ready' });

    const { row, items } = brainRows(await rig.menuListing('field-notes'), 'field-notes');
    expect({
      viewServing: row?.serving,
      layoutStatuses: items.map((item) => item.status),
    }).toEqual({
      viewServing: 'running',
      layoutStatuses: items.map(() => ''),
    });
  },
  120_000,
);
