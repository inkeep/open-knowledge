import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  HOST_STOP_WAIT_MS,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import { changeLocalAlias } from '@inkeep/openknowledge-local-brain';
import { readServerLock } from '@inkeep/openknowledge-server';
import type { ForwardedToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { createGatewayRoute } from '../../brain/gateway-route.ts';
import { createBrainDispatcher } from '../../brain/routing.ts';
import {
  CLI_ENTRY,
  createHostHome,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createGatewayClient } from './gateway-client.ts';

let hostHome: HostHome;
let hosts: HostProcess[];
let lockDirs: string[];

beforeEach(() => {
  const created = createHostHome();
  hostHome = { ...created, env: { ...created.env, [OK_TEST_STATE_ROOT_ENV]: undefined } };
  hosts = [];
  lockDirs = [];
});

afterEach(async () => {
  await stopHostAndServers(hostHome.paths, lockDirs);
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

function lockDirOf(folder: string): string {
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    return brainLockDir(folder, 'folder');
  } finally {
    vi.unstubAllEnvs();
  }
}

async function brainsCreateLocal(host = startHostProcess(hostHome)) {
  hosts.push(host);
  (await host.confirmed()).control.close();
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: 'OpenKnowledge Cloud',
    version: 'test',
    client: 'cli',
    launch: () => undefined,
  });
  const dispatch = createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: {},
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: hostHome.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
      }),
  });
  return async (fields: Record<string, unknown>, signal = new AbortController().signal) => {
    const call: ForwardedToolCall = {
      tool: 'brains',
      arguments: { op: { kind: 'create_local', ...fields } },
      client: undefined,
      readOnly: false,
      signal,
    };
    const result = await dispatch(call);
    return { isError: result.isError === true, answer: result.structuredContent };
  };
}

const LISTED_WITHIN_MS = 60_000;

async function listedAsBrain(
  create: Awaited<ReturnType<typeof brainsCreateLocal>>,
  folder: string,
  brain: Record<string, string>,
  signal?: AbortSignal,
) {
  await vi.waitFor(
    async () => {
      if (signal?.aborted) return;
      expect(await create({ source: 'existing', folder }, signal)).toMatchObject({
        isError: false,
        answer: { result: 'already-a-brain', folder, brain },
      });
    },
    { timeout: LISTED_WITHIN_MS, interval: 250 },
  );
}

test('brains create_local through the CLI and the background process makes a new folder brain, answers a rerun with the same brain, and refuses unsafe, key or full folders', async () => {
  const create = await brainsCreateLocal();
  const folder = join(hostHome.home, 'Documents', 'OpenKnowledge', 'Research');
  lockDirs.push(lockDirOf(folder));

  const brain = {
    alias: 'Research',
    qualifiedName: 'this-device/Research',
    folder,
    name: 'Research notes',
  };
  const created = await create({ source: 'new', folder, name: 'Research notes' });
  expect(created.isError).toBe(false);
  expect(['created', 'opening']).toContain((created.answer as { result: string }).result);
  expect(existsSync(folder)).toBe(true);
  await listedAsBrain(create, folder, brain);
  expect(await create({ source: 'existing', folder })).toMatchObject({
    isError: false,
    answer: { result: 'already-a-brain', folder, brain },
  });

  const full = join(hostHome.home, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'hello.md'), '# Hello\n');
  expect(await create({ source: 'new', folder: full })).toMatchObject({
    isError: true,
    answer: { error: { code: 'folder-not-empty' } },
  });
  expect(await create({ source: 'existing', folder: hostHome.home })).toMatchObject({
    isError: true,
    answer: { error: { code: 'unsafe-location' } },
  });
  const keys = join(hostHome.home, '.ssh');
  mkdirSync(keys);
  writeFileSync(join(keys, 'config'), 'Host example\n');
  expect(await create({ source: 'existing', folder: keys })).toMatchObject({
    isError: true,
    answer: { error: { code: 'unsafe-location', retryable: false } },
  });
  expect(existsSync(join(keys, '.openknowledge'))).toBe(false);
  expect(await create({ source: 'new', folder: join(folder, 'inner') })).toMatchObject({
    isError: true,
    answer: {
      error: { code: 'inside-brain', message: expect.stringContaining('this-device/Research') },
    },
  });
  expect(existsSync(join(folder, 'inner'))).toBe(false);
}, 120_000);

test("brains create_local imports an existing folder named relative to the CLI's working folder", async () => {
  const create = await brainsCreateLocal();
  const folder = join(hostHome.home, 'notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  lockDirs.push(lockDirOf(folder));

  const imported = await create({ source: 'existing', folder: 'notes' });
  expect(imported).toMatchObject({ isError: false, answer: { folder } });
  expect(['created', 'opening']).toContain((imported.answer as { result: string }).result);
  await listedAsBrain(create, folder, {
    alias: 'notes',
    qualifiedName: 'this-device/notes',
    folder,
    name: 'notes',
  });
}, 120_000);

async function importServingFolder(
  create: Awaited<ReturnType<typeof brainsCreateLocal>>,
  relativeFolder: string,
  signal: AbortSignal,
) {
  const folder = join(hostHome.home, relativeFolder);
  mkdirSync(folder, { recursive: true });
  const lockDir = lockDirOf(folder);
  lockDirs.push(lockDir);
  const fields = { source: 'existing', folder };
  let result = await create(fields, signal);
  if (z.object({ result: z.literal('opening') }).safeParse(result.answer).success) {
    await listedAsBrain(create, folder, { folder }, signal);
    result = await create(fields, signal);
  }
  expect(result).toMatchObject({ isError: false, answer: { brain: { folder } } });
  const { brain } = z
    .object({ brain: z.object({ id: z.string(), alias: z.string(), qualifiedName: z.string() }) })
    .parse(result.answer);
  const url = readServerLock(lockDir)?.url;
  if (!url) throw new Error(`No serving URL for ${folder}`);
  return { ...brain, folder, config: new URL('/v1/brains/local/bootstrap', url) };
}

async function servingId(endpoint: URL, signal: AbortSignal) {
  const response = await fetch(endpoint, {
    headers: { 'openknowledge-connection-type': 'cli', connection: 'close' },
    signal,
  });
  expect(response.status).toBe(200);
  return z.object({ projectId: z.string() }).parse(await response.json()).projectId;
}

async function expectOnlyBrainStopped(
  selector: string,
  target: Awaited<ReturnType<typeof importServingFolder>>,
  neighbor: Awaited<ReturnType<typeof importServingFolder>>,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = hostHome.env,
) {
  expect(target.id).not.toBe(neighbor.id);
  expect(await servingId(target.config, signal)).toBe(target.id);
  expect(await servingId(neighbor.config, signal)).toBe(neighbor.id);

  const stop = promisify(execFile)(
    process.execPath,
    [CLI_ENTRY, 'stop', selector, '--format', 'json'],
    {
      env,
      cwd: hostHome.home,
      signal,
    },
  );
  await expect
    .soft(stop.then(({ stdout }) => JSON.parse(stdout)))
    .resolves.toMatchObject({ stopped: true });
  await expect
    .soft(servingId(target.config, signal))
    .rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
  await expect(servingId(neighbor.config, signal)).resolves.toBe(neighbor.id);
}

test.for(['this-device', 'brains'])(
  'stop %s/all stops only the imported brain named all',
  { timeout: 120_000 },
  async (scope, { signal }) => {
    const create = await brainsCreateLocal();
    const target = await importServingFolder(create, 'all', signal);
    const neighbor = await importServingFolder(create, 'control', signal);
    expect(target.qualifiedName).toBe('this-device/all');
    await expectOnlyBrainStopped(`${scope}/${target.alias}`, target, neighbor, signal);
  },
);

test('stop by the assigned alias stops only the second folder with the same basename', {
  timeout: 120_000,
}, async ({ signal }) => {
  const create = await brainsCreateLocal();
  const first = await importServingFolder(create, join('one', 'notes'), signal);
  const second = await importServingFolder(create, join('two', 'notes'), signal);
  expect(first.alias).toBe('notes');
  expect(second.alias).toMatch(/^notes-.+/);
  await expectOnlyBrainStopped(second.alias, second, first, signal);
});

test.for(['notes', 'projects/notes'])(
  'stop %s still stops the brain after it is renamed, and only that brain',
  { timeout: 120_000 },
  async (selector, { signal }) => {
    const create = await brainsCreateLocal();
    const target = await importServingFolder(create, 'notes', signal);
    const neighbor = await importServingFolder(create, 'control', signal);
    expect(target.alias).toBe('notes');
    await expect(
      changeLocalAlias({
        projectsRoot: join(hostHome.paths.stateRoot, 'brains'),
        projectId: target.id,
        alias: 'journal',
      }),
    ).resolves.toEqual({ kind: 'changed', alias: 'journal' });
    await expectOnlyBrainStopped(selector, target, neighbor, signal);
  },
);

test.skipIf(process.platform === 'win32')(
  'stop by alias stops a serving brain whose folder was moved away, and only that brain',
  { timeout: 120_000 },
  async ({ signal }) => {
    const create = await brainsCreateLocal();
    const target = await importServingFolder(create, 'notes', signal);
    const neighbor = await importServingFolder(create, 'control', signal);
    renameSync(target.folder, `${target.folder}-moved`);
    await expectOnlyBrainStopped(target.alias, target, neighbor, signal);
  },
);

async function processStatus(signal: AbortSignal): Promise<unknown> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [CLI_ENTRY, 'ps', '--format', 'json'],
    {
      env: hostHome.env,
      cwd: hostHome.home,
      signal,
    },
  );
  return JSON.parse(stdout);
}

async function expectOnlyBrainStoppedAfterHostExit(
  host: HostProcess,
  selector: string,
  target: Awaited<ReturnType<typeof importServingFolder>>,
  neighbor: Awaited<ReturnType<typeof importServingFolder>>,
  signal: AbortSignal,
  stopEnv?: NodeJS.ProcessEnv,
) {
  const { control, discovery } = await host.confirmed(undefined, signal);
  try {
    expect(discovery.pid).toBe(host.child.pid);
    await control.request('stop', {}, { timeoutMs: HOST_STOP_WAIT_MS });
  } finally {
    control.close();
  }
  expect(await host.exited).toBe(0);
  const { leftovers } = z
    .object({
      running: z.literal(false),
      leftoversScan: z.literal('complete'),
      leftovers: z.array(
        z.object({
          kind: z.literal('project-server'),
          brainRoot: z.string(),
          reason: z.undefined().optional(),
          startTimeUnknown: z.undefined().optional(),
        }),
      ),
    })
    .parse(await processStatus(signal));
  expect(leftovers.map((entry) => entry.brainRoot).sort()).toEqual(
    [target.folder, neighbor.folder].sort(),
  );
  await expectOnlyBrainStopped(selector, target, neighbor, signal, stopEnv);
  await expect(processStatus(signal)).resolves.toMatchObject({
    running: false,
    leftoversScan: 'complete',
  });
}

test('stop this-device/all stops only the imported brain named all after the host exits', {
  timeout: 120_000,
}, async ({ signal }) => {
  const host = startHostProcess(hostHome);
  const create = await brainsCreateLocal(host);
  const target = await importServingFolder(create, 'all', signal);
  const neighbor = await importServingFolder(create, 'control', signal);
  expect(target.qualifiedName).toBe('this-device/all');
  await expectOnlyBrainStoppedAfterHostExit(host, target.qualifiedName, target, neighbor, signal);
});

test('stop by the assigned alias stops only the second folder with the same basename after the host exits', {
  timeout: 120_000,
}, async ({ signal }) => {
  const host = startHostProcess(hostHome);
  const create = await brainsCreateLocal(host);
  const first = await importServingFolder(create, join('one', 'notes'), signal);
  const second = await importServingFolder(create, join('two', 'notes'), signal);
  expect(first.alias).toBe('notes');
  expect(second.alias).toMatch(/^notes-.+/);
  await expectOnlyBrainStoppedAfterHostExit(host, second.alias, second, first, signal);
});

test.skipIf(process.platform === 'win32')(
  'stop by alias ends a brain server left behind when the home folder is reached through a link',
  { timeout: 120_000 },
  async ({ signal }) => {
    const host = startHostProcess(hostHome);
    const create = await brainsCreateLocal(host);
    const target = await importServingFolder(create, 'notes', signal);
    const neighbor = await importServingFolder(create, 'control', signal);
    const linkParent = mkdtempSync(join(tmpdir(), 'ok-home-link-'));
    onTestFinished(() => rmSync(linkParent, { recursive: true, force: true }));
    const linkedHome = join(linkParent, 'home');
    symlinkSync(hostHome.home, linkedHome);
    await expectOnlyBrainStoppedAfterHostExit(host, target.alias, target, neighbor, signal, {
      ...hostHome.env,
      HOME: linkedHome,
      USERPROFILE: linkedHome,
      OK_LOCAL_DEV_PROFILE: linkedHome,
    });
  },
);

async function exitHostLeavingServers(host: HostProcess, signal: AbortSignal) {
  const { control } = await host.confirmed(undefined, signal);
  try {
    await control.request('stop', {}, { timeoutMs: HOST_STOP_WAIT_MS });
  } finally {
    control.close();
  }
  expect(await host.exited).toBe(0);
}

async function stopJson(selector: string, signal: AbortSignal): Promise<unknown> {
  const stop = await promisify(execFile)(
    process.execPath,
    [CLI_ENTRY, 'stop', selector, '--format', 'json'],
    { env: hostHome.env, cwd: hostHome.home, signal },
  ).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
  return JSON.parse(stop.stdout);
}

test.skipIf(process.platform === 'win32')(
  'stop by a saved alias whose folder moved reports the missing folder',
  { timeout: 120_000 },
  async ({ signal }) => {
    const host = startHostProcess(hostHome);
    const create = await brainsCreateLocal(host);
    const target = await importServingFolder(create, 'notes', signal);
    await exitHostLeavingServers(host, signal);
    const stopAll = await promisify(execFile)(
      process.execPath,
      [CLI_ENTRY, 'stop', 'all', '--format', 'json'],
      { env: hostHome.env, cwd: hostHome.home, signal },
    );
    expect(JSON.parse(stopAll.stdout)).toMatchObject({ stopped: true });
    renameSync(target.folder, `${target.folder}-moved`);

    await expect(stopJson('notes', signal)).resolves.toMatchObject({
      error: {
        code: 'brain-stop-failed',
        message: expect.stringContaining(
          'is missing; if it moved, open it in OpenKnowledge from its new location',
        ),
      },
    });
  },
);

test.skipIf(process.platform === 'win32')(
  'while a later background process that does not serve it runs, stop by a saved alias ends the server an earlier one left behind, then reports the missing folder once it moves',
  { timeout: 120_000 },
  async ({ signal }) => {
    const host = startHostProcess(hostHome);
    const create = await brainsCreateLocal(host);
    const target = await importServingFolder(create, 'notes', signal);
    const neighbor = await importServingFolder(create, 'control', signal);
    await exitHostLeavingServers(host, signal);
    const later = startHostProcess(hostHome);
    hosts.push(later);
    const { control, discovery } = await later.confirmed(undefined, signal);
    try {
      expect(discovery.pid).toBe(later.child.pid);
      expect(await control.request('status')).toMatchObject({ children: [] });
    } finally {
      control.close();
    }

    await expectOnlyBrainStopped(target.alias, target, neighbor, signal);

    renameSync(target.folder, `${target.folder}-moved`);
    await expect(stopJson(target.alias, signal)).resolves.toMatchObject({
      error: {
        code: 'brain-stop-failed',
        message: expect.stringContaining(
          'is missing; if it moved, open it in OpenKnowledge from its new location',
        ),
      },
    });
  },
);
