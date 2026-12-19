// @vitest-environment node

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brainIndexCue,
  DESKTOP_PRODUCTS,
  MCP_BRAIN_INDEX_MAX_CHARS,
} from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import {
  backgroundHostPaths,
  ensureGatewayToken,
  GATEWAY_CONFLICT,
  GATEWAY_DISCOVERY_VERSION,
  serveControlSocket,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import { RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import {
  type FederatedBrains,
  loadFederatedMcpFetch,
  loadFederatedTools,
} from '@inkeep/openknowledge-server/brain-mcp';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { GATEWAY_START_WAIT_MS } from '../../background-host/host/gateway-client.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../../background-host/testing/host-process.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../../background-host/testing/local-folder-brain.test-helper.ts';
import {
  cloudCliOnPath,
  syncedFoldersInstructions,
  writeBrainIndex,
} from '../../integrations/discovery-skill-index.ts';
import { type CloudPipe, createCloudPipe } from './pipe.ts';
import { createSqliteBrains } from './sqlite-bridge/brains.ts';

let hostHome: HostHome;
let hosts: HostProcess[];
let port: number;
let pipes: CloudPipe[];
let notes: ImportedLocalBrain;
let fallbackHosts: { close(): Promise<void> }[];

function fallbackStartFolder() {
  return async (entry: Parameters<typeof startFolderBrainHost>[0]) => {
    const started = await startFolderBrainHost(entry, { stateRoot: hostHome.paths.stateRoot });
    fallbackHosts.push(started);
    return started.url;
  };
}

function startHost() {
  const host = startHostProcess(hostHome, ['--port', String(port)]);
  hosts.push(host);
  return host;
}

interface FakeFallback {
  readonly projects: FederatedBrains & { close(): Promise<void> };
  readonly created: number;
  readonly closed: number;
}

function fakeFallbacks() {
  const state = { created: 0, closed: 0 };
  return {
    state,
    create: () => {
      state.created++;
      return {
        list: async () => [],
        call: async () => ({ content: [{ type: 'text' as const, text: 'in-process' }] }),
        close: async () => {
          state.closed++;
        },
      } satisfies FakeFallback['projects'];
    },
  };
}

function pipe(overrides: Partial<Parameters<typeof createCloudPipe>[0]> = {}) {
  const fallbacks = fakeFallbacks();
  const created = createCloudPipe({
    startupCwd: hostHome.home,
    paths: hostHome.paths,
    cliEntry: CLI_ENTRY,
    launch: () => undefined,
    waitMs: 300,
    pollMs: 100,
    createFallback: fallbacks.create,
    ...overrides,
  });
  pipes.push(created);
  return { pipe: created, fallbacks: fallbacks.state };
}

async function connectPipe(created: CloudPipe, serveOptions: Record<string, unknown> = {}) {
  const serve = await loadFederatedMcpFetch('0.0.0');
  return connectFetchMcpClient(
    'https://pipe.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), created.brains, {
        relay: created.relay,
        ...serveOptions,
      });
    },
    { era: 'modern' },
  );
}

const call = (tool: string, args: Record<string, unknown> = {}, readOnly = true) => ({
  tool,
  arguments: args,
  client: undefined,
  readOnly,
  signal: new AbortController().signal,
});

function text(result: unknown): string {
  return JSON.stringify(result);
}

beforeEach(async () => {
  hostHome = createHostHome();
  hosts = [];
  pipes = [];
  fallbackHosts = [];
  port = await freePort();
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const created of pipes) await created.brains.close();
  for (const started of fallbackHosts) await started.close().catch(() => undefined);
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths, [notes.lockDir]);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test('a tool call is relayed to the live gateway, which runs the brain as its own child', async () => {
  const host = startHost();
  const { control } = await host.confirmed();
  const { pipe: created, fallbacks } = pipe();
  const ran = await created.relay.call(call('exec', { brain: 'projects/notes', command: 'ls' }));
  expect(text(ran)).not.toContain('"isError":true');
  expect(created.mode()).toBe('gateway');
  expect(await control.request('status')).toMatchObject({
    children: [expect.objectContaining({ alias: 'notes', owner: 'spawned' })],
  });
  expect(fallbacks.closed).toBe(0);
  control.close();
}, 120_000);

test('with no gateway, a call the table sends to the process starts the host once, waits for it and relays the call', async () => {
  let launches = 0;
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    waitMs: 30_000,
    launch: () => {
      launches++;
      startHost();
    },
  });
  const listed = await created.relay.call(call('brains'));
  expect(text(listed)).toContain('this-device/notes');
  expect(launches).toBe(1);
  expect(created.mode()).toBe('gateway');
}, 120_000);

test('a call cancelled before the background process starts launches nothing and says nothing ran', async () => {
  let launches = 0;
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    launch: () => {
      launches++;
    },
  });
  const controller = new AbortController();
  controller.abort();
  const answered = await created.relay.call({ ...call('brains'), signal: controller.signal });
  expect(answered?.structuredContent).toEqual({
    error: {
      code: 'api-canceled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
    },
  });
  expect(launches).toBe(0);
});

test('a call cancelled while the background process starts is not forwarded to it', async () => {
  const controller = new AbortController();
  const methods: string[] = [];
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    waitMs: 30_000,
    launch: () => {
      startHost();
      controller.abort();
    },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const method = request.headers.get('mcp-method');
      if (method !== null) methods.push(method);
      return fetch(request);
    },
  });
  const answered = await created.relay.call({ ...call('brains'), signal: controller.signal });
  expect(created.mode()).toBe('gateway');
  expect(answered?.structuredContent).toMatchObject({ error: { code: 'api-canceled' } });
  expect(methods).not.toContain('tools/call');
}, 120_000);

test('a call cancelled while the background process fails to start says nothing ran, not that the start failed', async () => {
  const controller = new AbortController();
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    launch: () => {
      controller.abort();
      return { refused: 'The app is not installed.' };
    },
  });
  const answered = await created.relay.call({ ...call('brains'), signal: controller.signal });
  expect(answered?.structuredContent).toEqual({
    error: {
      code: 'api-canceled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
    },
  });
});

test('when no gateway appears in time, a call the table sends to the process is answered with why, never in-process, and the next call tries again', async () => {
  let launches = 0;
  const logged: string[] = [];
  const { pipe: created, fallbacks } = pipe({
    appSignedIn: () => true,
    launch: () => {
      launches++;
    },
    log: (message) => logged.push(message),
  });
  for (const attempt of [1, 2]) {
    const answered = await created.relay.call(call('brains'));
    expect(answered?.structuredContent).toMatchObject({
      error: {
        code: 'gateway-unavailable',
        message: expect.stringMatching(/^OpenKnowledge[^.]* didn't start within/),
      },
    });
    expect(launches).toBe(attempt);
  }
  expect(created.mode()).toBe('idle');
  expect(fallbacks.created).toBe(1);
  expect(logged.filter((message) => message.startsWith('answering in-process'))).toEqual([]);
});

test('with no gateway, a call to a local brain is answered in-process and starts nothing', async () => {
  let launches = 0;
  const { pipe: created } = pipe({
    launch: () => {
      launches++;
    },
    createFallback: () =>
      createSqliteBrains({
        startupCwd: hostHome.home,
        brainsRoot: join(hostHome.paths.stateRoot, 'brains'),
        startFolder: fallbackStartFolder(),
      }),
  });
  for (const brain of ['projects/notes', 'notes'])
    expect(await created.relay.call(call('exec', { brain, command: 'ls' }))).toBeUndefined();
  expect(launches).toBe(0);
  expect(created.mode()).toBe('fallback');
}, 60_000);

test('with no gateway a device call ends as unavailable, and the pipe stays out of its in-process mode', async () => {
  const deviceSettings = deviceSettingsTool();
  const logged: string[] = [];
  const { pipe: created } = pipe({ deviceSettings, log: (message) => logged.push(message) });
  const client = await connectPipe(created, { deviceSettings });
  onTestFinished(() => client.close());
  const result = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'get_device' } },
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'gateway-unavailable',
      message: expect.stringMatching(
        /^The settings kept on this computer could not be read or changed\. OpenKnowledge[^.]* didn't start within \d+ seconds\. Details: \S/,
      ),
    },
  });
  expect(created.mode()).toBe('idle');
  expect(logged.filter((message) => message.startsWith('answering in-process'))).toEqual([]);
});

test('an app-kind entry lists the device kinds with nothing running, and starts nothing to do it', async () => {
  let launches = 0;
  const deviceSettings = deviceSettingsTool();
  const { pipe: created } = pipe({
    deviceSettings,
    launch: () => {
      launches++;
    },
  });
  const client = await connectPipe(created, { deviceSettings });
  onTestFinished(() => client.close());
  const settings = (await client.listTools()).tools.find((tool) => tool.name === 'settings');
  const op = settings?.inputSchema.properties?.op as {
    oneOf?: { properties?: { kind?: { const?: string } } }[];
  };
  const kinds = op.oneOf?.map((branch) => branch.properties?.kind?.const);
  expect(kinds).toContain('get_device');
  expect(kinds).toContain('update_device');
  expect(launches).toBe(0);
  expect(created.mode()).toBe('idle');
});

test('a device call from the stdio entry is relayed to an app-kind background process and answers its settings', async () => {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(port), '--host-kind', 'app'],
  );
  hosts.push(host);
  (await host.confirmed()).control.close();
  const deviceSettings = deviceSettingsTool();
  const { pipe: created } = pipe({ deviceSettings });
  const client = await connectPipe(created, { deviceSettings });
  onTestFinished(() => client.close());
  const result = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'get_device' } },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    settings: {
      'diagnostics.record': {
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  expect(created.mode()).toBe('gateway');
}, 120_000);

test('a device call from the stdio entry that loses its answer is worded by whether it read or changed', async () => {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(port), '--host-kind', 'app'],
  );
  hosts.push(host);
  (await host.confirmed()).control.close();
  const sent: string[] = [];
  const deviceSettings = deviceSettingsTool();
  const { pipe: created } = pipe({
    deviceSettings,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.pathname.endsWith('/mcp')) return fetch(input, init);
      sent.push(url.pathname);
      throw new Error('socket hang up');
    },
  });
  const client = await connectPipe(created, { deviceSettings });
  onTestFinished(() => client.close());
  const read = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'get_device' } },
  });
  const changed = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'update_device', set: { 'diagnostics.record': false } } },
  });
  expect(sent).toHaveLength(2);
  expect(read.structuredContent).toMatchObject({ error: { code: 'local-request-interrupted' } });
  expect(text(read)).toContain(
    'The connection ended before this computer’s settings could be read. Nothing was changed, and the call was not sent again.',
  );
  expect(changed.structuredContent).toMatchObject({
    error: { code: 'local-request-interrupted' },
  });
  expect(text(changed)).toContain(
    'The connection ended before it was known whether this computer’s settings change was saved. The change may already be saved, and it was not sent again.',
  );
}, 120_000);

test('a device change from the stdio entry that could not be sent is tried once more and ends as unavailable', async () => {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(port), '--host-kind', 'app'],
  );
  hosts.push(host);
  (await host.confirmed()).control.close();
  const sent: string[] = [];
  const deviceSettings = deviceSettingsTool();
  const { pipe: created } = pipe({
    deviceSettings,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.pathname.endsWith('/mcp')) return fetch(input, init);
      sent.push(url.pathname);
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('Connect Timeout Error'), {
          code: 'UND_ERR_CONNECT_TIMEOUT',
        }),
      });
    },
  });
  const client = await connectPipe(created, { deviceSettings });
  onTestFinished(() => client.close());
  const changed = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'update_device', set: { 'diagnostics.record': false } } },
  });
  expect(sent).toHaveLength(2);
  expect(changed.structuredContent).toMatchObject({
    error: {
      code: 'gateway-unavailable',
      message:
        'The settings kept on this computer could not be read or changed. The background process stopped answering.',
    },
  });
  expect(created.mode()).not.toBe('fallback');
}, 120_000);

test('create_local with no gateway answers why the background process is unreachable instead of falling back', async () => {
  const { pipe: created } = pipe({ launch: () => undefined });
  const op = { kind: 'create_local', source: 'new', folder: 'Research' };
  const refused = await created.relay.call(call('brains', { op }, false));
  expect(refused?.structuredContent).toEqual({
    error: {
      code: 'gateway-unavailable',
      message: expect.stringMatching(/^OpenKnowledge[^.]* didn't start within/),
      retryable: true,
    },
  });
  expect(created.mode()).toBe('idle');
});

test('create_local whose background process launch was refused is not retryable', async () => {
  const { pipe: created } = pipe({ launch: () => ({ refused: 'The app is not installed.' }) });
  const op = { kind: 'create_local', source: 'new', folder: 'Research' };
  const refused = await created.relay.call(call('brains', { op }, false));
  expect(refused?.structuredContent).toEqual({
    error: { code: 'gateway-unavailable', message: 'The app is not installed.', retryable: false },
  });
});

test('a fallback session hands later calls to the gateway and closes its in-process hosts', async () => {
  const { pipe: created, fallbacks } = pipe();
  expect(await created.relay.call(call('brains'))).toBeUndefined();
  expect(created.mode()).toBe('fallback');
  await startHost().confirmed();
  const deadline = Date.now() + 10_000;
  while (created.mode() !== 'gateway' && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  expect(created.mode()).toBe('gateway');
  expect(fallbacks.closed).toBe(1);
  expect(text(await created.relay.call(call('brains')))).toContain('this-device/notes');
}, 120_000);

test('gateway handover drains a fallback write before closing its brain connection', async () => {
  await loadFederatedTools();
  const starting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const forwarded = vi.fn();
  const schedule = globalThis.setTimeout;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let restoreClock: (() => void) | undefined;
  const fallback = createSqliteBrains({
    startupCwd: hostHome.home,
    brainsRoot: join(hostHome.paths.stateRoot, 'brains'),
    startFolder: async (entry) => {
      starting.resolve();
      await resume.promise;
      const started = await startFolderBrainHost(entry, { stateRoot: hostHome.paths.stateRoot });
      fallbackHosts.push(started);
      return started.url;
    },
  });
  const close = vi.spyOn(fallback, 'close');
  const write = vi.spyOn(fallback, 'call');
  const { pipe: created } = pipe({
    createFallback: () => fallback,
    fetch: async (input, init) => {
      forwarded();
      return fetch(input, init);
    },
    log: (message) => {
      if (message === 'waiting for in-process handover') {
        const clock = vi
          .spyOn(globalThis, 'setTimeout')
          .mockImplementation((callback, ms, ...args) => {
            if (ms === GATEWAY_START_WAIT_MS && deadline === undefined) {
              deadline = schedule(() => {}, 0);
              clearTimeout(deadline);
              return deadline;
            }
            return schedule(callback, ms, ...args);
          });
        restoreClock = () => clock.mockRestore();
        waiting.resolve();
      }
    },
  });
  expect(await created.relay.call(call('brains'))).toBeUndefined();
  const [target] = await created.brains.list({ fresh: false });
  const pending = created.brains.call(
    target,
    call('exec', { command: 'cat >> handover.md', stdin: '# Kept through handover\n' }, false),
  );
  try {
    await starting.promise;
    await startHost().confirmed();
    await expect.poll(() => created.mode()).toBe('gateway');
    const closesDuringCall = close.mock.calls.length;
    const gatewayCall = created.relay.call(
      call('exec', { brain: 'projects/notes', command: 'cat handover.md' }),
    );
    await waiting.promise;
    restoreClock?.();
    expect(deadline).toBeDefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(forwarded).not.toHaveBeenCalled();
    resume.resolve();
    expect(text(await pending)).not.toContain('"isError":true');
    expect(closesDuringCall).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
    await expect.poll(() => close.mock.calls.length).toBe(1);
    const read = await gatewayCall;
    expect(read).toMatchObject({ structuredContent: { stdout: '# Kept through handover\n' } });
    expect(text(read)).not.toContain('"isError":true');
  } finally {
    restoreClock?.();
    clearTimeout(deadline);
    resume.resolve();
    await pending;
    await fallback.close();
  }
}, 120_000);

test('gateway handover keeps one fallback through brain resolution and the append', async () => {
  const resolved = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  const createFallback = vi.fn(() => {
    const fallback = createSqliteBrains({
      startupCwd: hostHome.home,
      brainsRoot: join(hostHome.paths.stateRoot, 'brains'),
      startFolder: fallbackStartFolder(),
    });
    const resolve = fallback.resolve;
    if (!resolve) throw new Error('Missing fallback brain resolution');
    fallback.resolve = async (selector) => {
      const target = await resolve(selector);
      resolved.resolve();
      await resume.promise;
      return target;
    };
    return fallback;
  });
  const { pipe: created } = pipe({
    createFallback,
    log: (message) => {
      if (message === 'in-process handover ended') retired.resolve();
    },
  });
  const client = await connectPipe(created);
  const pending = client.callTool({
    name: 'exec',
    arguments: {
      brain: 'projects/notes',
      command: 'cat >> resolved.md',
      stdin: '# Resolved before handover\n',
    },
  });
  try {
    await resolved.promise;
    await startHost().confirmed();
    await expect.poll(() => created.mode()).toBe('gateway');
    resume.resolve();
    expect(text(await pending)).not.toContain('"isError":true');
    expect(createFallback).toHaveBeenCalledTimes(1);
    await retired.promise;
    expect(
      await created.relay.call(
        call('exec', { brain: 'projects/notes', command: 'cat resolved.md' }),
      ),
    ).toMatchObject({ structuredContent: { stdout: '# Resolved before handover\n' } });
  } finally {
    resume.resolve();
    await pending;
    await client.close();
  }
}, 120_000);

test.each(['finish', 'reject', 'shutdown', 'cancel'] as const)(
  'gateway handover preserves pending fallback metadata until %s',
  async (outcome) => {
    const completion = Promise.withResolvers<Awaited<ReturnType<FederatedBrains['list']>>>();
    const enteredWait = Promise.withResolvers<void>();
    const failure = new Error('metadata failed');
    const close = vi.fn(async () => {
      completion.resolve([]);
    });
    const { pipe: created } = pipe({
      log: (message) => {
        if (message === 'waiting for in-process handover') {
          if (outcome === 'cancel') vi.useFakeTimers();
          enteredWait.resolve();
        }
      },
      createFallback: () => ({
        list: () => completion.promise,
        call: async () => ({ content: [] }),
        close,
      }),
    });
    expect(await created.relay.call(call('brains'))).toBeUndefined();
    const pending = created.brains.list({ fresh: false }).then(
      (brains) => ({ projects: brains }),
      (error: unknown) => ({ error }),
    );
    try {
      await startHost().confirmed();
      await expect.poll(() => created.mode()).toBe('gateway');
      expect(close).not.toHaveBeenCalled();
      if (outcome === 'cancel') {
        await loadFederatedTools();
        const controller = new AbortController();
        const waiting = created.relay.call({
          ...call('exec', { brain: 'projects/notes', command: 'echo late > late.md' }, false),
          signal: controller.signal,
        });
        await enteredWait.promise;
        expect(vi.getTimerCount()).toBe(1);
        controller.abort();
        const result = Promise.race([
          waiting,
          new Promise<'still waiting'>((resolve) =>
            setTimeout(() => resolve('still waiting'), 100),
          ),
        ]);
        await vi.advanceTimersByTimeAsync(100);
        expect(await result).toMatchObject({
          isError: true,
          structuredContent: {
            error: {
              code: 'api-canceled',
              message: 'The request was cancelled before it was sent, so nothing ran.',
            },
          },
        });
        vi.useRealTimers();
        expect(close).not.toHaveBeenCalled();
      }
      if (outcome === 'shutdown') await created.brains.close();
      else if (outcome === 'reject') completion.reject(failure);
      else completion.resolve([]);
      expect(await pending).toEqual(outcome === 'reject' ? { error: failure } : { projects: [] });
      await expect.poll(() => close.mock.calls.length).toBe(1);
      await created.brains.close();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      completion.resolve([]);
      await pending;
    }
  },
  120_000,
);

test('gateway handover times out without forwarding or closing pending fallback work', async () => {
  const completion = Promise.withResolvers<Awaited<ReturnType<FederatedBrains['list']>>>();
  const enteredWait = Promise.withResolvers<void>();
  const logged: string[] = [];
  const forwarded = vi.fn();
  const close = vi.fn(async () => {});
  const { pipe: created } = pipe({
    createFallback: () => ({
      list: () => completion.promise,
      call: async () => ({ content: [] }),
      close,
    }),
    fetch: async (input, init) => {
      forwarded();
      return fetch(input, init);
    },
    log: (message) => {
      logged.push(message);
      if (message === 'waiting for in-process handover') {
        vi.useFakeTimers();
        enteredWait.resolve();
      }
    },
  });
  expect(await created.relay.call(call('brains'))).toBeUndefined();
  const pending = created.brains.list({ fresh: false });
  try {
    await startHost().confirmed();
    await expect.poll(() => created.mode()).toBe('gateway');
    const waiting = created.relay.call(call('exec', { brain: 'projects/notes', command: 'ls' }));
    await enteredWait.promise;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(GATEWAY_START_WAIT_MS);
    expect(await waiting).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'gateway-unavailable',
          message: expect.stringContaining('nothing was forwarded or applied'),
          retryable: true,
        },
      },
    });
    expect(forwarded).not.toHaveBeenCalled();
    expect(text(await waiting)).toContain(
      'local brain connection is still finishing earlier requests',
    );
    expect(logged).toContain('in-process handover timed out');
    expect(close).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    completion.resolve([]);
    await pending;
  }
}, 120_000);

test('a gateway on another version switches the tool list and announces the change', async () => {
  await startHost().confirmed();
  const { pipe: created } = pipe({ version: '0.0.0-older-pipe' });
  let announced = 0;
  created.relay.attach?.({ toolListChanged: () => announced++ });
  expect(await created.relay.listTools?.()).toBeUndefined();
  const answered = await created.relay.call(call('brains'));
  expect(text(answered)).toContain('notes');
  expect(text(answered)).not.toContain('"isError":true');
  expect(announced).toBe(1);
  const listed = await created.relay.listTools?.();
  const names = listed?.tools.map((tool) => (tool as { readonly name: string }).name);
  expect(names).toContain('brains');
  expect(names).not.toContain('projects');
  await created.relay.call(call('brains'));
  expect(announced).toBe(1);
}, 120_000);

test('once the gateway that switched the tool list is gone, a tool-list request sends its token nowhere', async () => {
  const host = startHost();
  await host.confirmed();
  const sent: string[] = [];
  const noted: string[] = [];
  const { pipe: created } = pipe({
    version: '0.0.0-older-pipe',
    log: (message) => noted.push(message),
    fetch: async (input, init) => {
      sent.push(String(input));
      return fetch(input, init);
    },
  });
  await created.relay.call(call('brains'));
  expect((await created.relay.listTools?.())?.tools.length).toBeGreaterThan(0);
  expect(sent.length).toBeGreaterThan(0);
  await stopHostAndServers(hostHome.paths);
  await host.exited;
  sent.length = 0;
  expect(await created.relay.listTools?.().catch(() => 'rejected')).toBeUndefined();
  expect(sent).toEqual([]);
  expect(noted).toContainEqual(
    "the background process's tool list could not be read (the background process is not running)",
  );
}, 120_000);

test('once the host stops, the agent heartbeat sends its token nowhere', async () => {
  const host = startHost();
  await host.confirmed();
  const sent: { url: string; authorized: boolean }[] = [];
  const { pipe: created } = pipe({
    heartbeatMs: 100,
    fetch: async (input, init) => {
      sent.push({
        url: String(input),
        authorized: new Headers(init?.headers).has('authorization'),
      });
      return fetch(input, init);
    },
  });
  initialize(created, 'claude-code');
  await until(
    async () => sent.filter((request) => request.url.endsWith('/_ok/agent')).length,
    (count) => count >= 2,
  );
  await stopHostAndServers(hostHome.paths);
  await host.exited;
  sent.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(sent.filter((request) => request.authorized)).toEqual([]);
}, 120_000);

test('the host refuses an agent heartbeat from a web page even when it carries the token', async () => {
  const host = startHost();
  const { discovery } = await host.confirmed();
  const response = await fetch(`${discovery.url}/_ok/agent`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${host.token()}`,
      origin: 'https://evil.example',
      'content-type': 'application/json',
      'openknowledge-session-id': 'web-page',
    },
    body: JSON.stringify({ pipePid: 4242 }),
  });
  await response.text();
  expect(response.status).toBe(403);
  expect(await menuAgents(host)).toEqual([]);
}, 120_000);

test('every tool-list request the gateway cannot answer is noted with its cause and the bundled list is kept', async () => {
  await startHost().confirmed();
  const noted: string[] = [];
  const unreadableBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('body stream broke'));
        },
      }),
    );
  const answers: [() => Response, RegExp][] = [
    [
      () => {
        throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
      },
      /tool list could not be read \(fetch failed\)$/,
    ],
    [() => new Response('nope', { status: 500 }), /tool list could not be read \(HTTP 500\)$/],
    [unreadableBody, /tool list could not be read \(body stream broke\)$/],
    [() => new Response('not json'), /tool list could not be parsed$/],
  ];
  let answer: (() => Response) | undefined;
  const { pipe: created } = pipe({
    version: '0.0.0-older-pipe',
    log: (message) => noted.push(message),
    fetch: async (input, init) => {
      if (answer && new Headers(init?.headers).get('mcp-method') === 'tools/list') return answer();
      return fetch(input, init);
    },
  });
  await created.relay.call(call('brains'));
  for (const [respond, cause] of answers) {
    answer = respond;
    noted.length = 0;
    expect(await created.relay.listTools?.()).toBeUndefined();
    expect(noted).toEqual([expect.stringMatching(cause)]);
  }
}, 120_000);

const bareExec = () => call('exec', { command: 'ls' });
const ranInNotes = (result: unknown) =>
  expect(text(result), 'the call ran without a brain').not.toContain('"isError":true');

test('D11: the pipe forwards the client working directory, so a call with no brain runs in the brain it started in', async () => {
  await startHost().confirmed();
  const outside = pipe().pipe;
  expect(text(await outside.relay.call(bareExec()))).toContain('"isError":true');
  ranInNotes(await pipe({ startupCwd: notes.contentRoot }).pipe.relay.call(bareExec()));
}, 120_000);

test('D11: a pipe pinned to a brain path sends every call to that brain', async () => {
  await startHost().confirmed();
  ranInNotes(await pipe({ pinned: 'projects/notes' }).pipe.relay.call(bareExec()));
}, 120_000);

test('D11: a pipe pinned to a brain id sends every call to that brain', async () => {
  await startHost().confirmed();
  ranInNotes(await pipe({ pinnedId: notes.projectId }).pipe.relay.call(bareExec()));
}, 120_000);

test.each([
  [
    { OPENKNOWLEDGE_HOSTED_AGENT: '1', OK_CONNECTION_ID: 'thread-7', OK_AGENT_NAME: 'codex' },
    { type: 'desktop_acp_mcp', id: 'thread-7', name: 'codex' },
  ],
  [{ CODEX_THREAD_ID: 'codex-7' }, { type: 'local_mcp', id: 'codex-7', name: 'codex' }],
  [{}, { type: 'local_mcp', name: 'codex-mcp-client' }],
])(
  'a tool call relayed to the gateway names its connection type, session and agent (%j)',
  async (env, expected) => {
    await startHost().confirmed();
    const sent: { type: string | null; id: string | null; name: string | null }[] = [];
    const { pipe: created } = pipe({
      env,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.headers.get('mcp-method') === 'tools/call')
          sent.push({
            type: request.headers.get(CONNECTION_TYPE_HEADER),
            id: request.headers.get(SESSION_ID_HEADER),
            name: request.headers.get(SESSION_NAME_HEADER),
          });
        return fetch(request);
      },
    });
    initialize(created, 'codex-mcp-client');

    ranInNotes(
      await created.relay.call({
        ...call('exec', { brain: 'projects/notes', command: 'ls' }),
        client: { name: 'codex-mcp-client' },
      }),
    );

    expect(sent).toEqual([{ id: expect.any(String), ...expected }]);
  },
  120_000,
);

test('a gateway on the same version keeps the bundled tool list', async () => {
  await startHost().confirmed();
  const { pipe: created } = pipe({ version: RUNTIME_VERSION });
  let announced = 0;
  created.relay.attach?.({ toolListChanged: () => announced++ });
  await created.relay.call(call('brains'));
  expect(announced).toBe(0);
  expect(await created.relay.listTools?.()).toBeUndefined();
}, 120_000);

test('a refused connection re-resolves the gateway and retries the call', async () => {
  await startHost().confirmed();
  let refusals = 1;
  const { pipe: created } = pipe({
    fetch: async (input, init) => {
      if (refusals-- > 0)
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      return fetch(input, init);
    },
  });
  expect(text(await created.relay.call(call('brains')))).toContain('this-device/notes');
}, 120_000);

test('a call refused because the process is ending is sent again through the next gateway', async () => {
  await startHost().confirmed();
  let refusals = 1;
  const { pipe: created } = pipe({
    fetch: async (input, init) => {
      if (refusals-- > 0)
        return Response.json(
          {
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'It was ending and took no call.',
              data: { code: 'host-ending', retryable: true, status: 503, appliedNothing: true },
            },
            id: null,
          },
          { status: 503 },
        );
      return fetch(input, init);
    },
  });
  expect(text(await created.relay.call(call('brains')))).toContain('this-device/notes');
}, 120_000);

test('a blocked connection to the background app says nothing ran instead of may have run', async () => {
  await startHost().confirmed();
  const { pipe: created } = pipe({
    fetch: async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect EPERM'), { code: 'EPERM' }),
      });
    },
  });
  const failed = text(await created.relay.call(call('write', { brain: 'projects/notes' }, false)));
  expect(failed).toContain('local-connection-blocked');
  expect(failed).toContain('nothing ran');
  expect(failed).toContain('MCP server');
}, 120_000);

test('a connection blocked after a refused one is still reported as blocked, not as possibly run', async () => {
  await startHost().confirmed();
  let calls = 0;
  const { pipe: created } = pipe({
    fetch: async () => {
      calls++;
      const code = calls === 1 ? 'ECONNREFUSED' : 'EPERM';
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error(`connect ${code}`), { code }),
      });
    },
  });
  const failed = text(await created.relay.call(call('write', { brain: 'projects/notes' }, false)));
  expect(calls).toBe(2);
  expect(failed).toContain('local-connection-blocked');
  expect(failed).not.toContain('may already have run');
}, 120_000);

test('any other mid-request failure of a write reports that the call may have run', async () => {
  await startHost().confirmed();
  const { pipe: created } = pipe({
    fetch: async () => {
      throw new Error('socket hang up');
    },
  });
  const failed = text(await created.relay.call(call('write', { brain: 'projects/notes' }, false)));
  expect(failed).toContain('brain-unavailable');
  expect(failed).toContain('may already have run');
}, 120_000);

test('the stdio pipe relays tool calls to the running host and adds no row to the menu', async () => {
  const host = startHost();
  await host.confirmed();
  const child = spawn(process.execPath, [CLI_ENTRY, 'mcp'], {
    cwd: hostHome.home,
    env: hostHome.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      lines.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  const answer = async (id: number) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const found = lines.find((line) => line.id === id);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no answer for ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'pipe-test', version: '1' },
      },
    });
    expect(await answer(1)).toMatchObject({ result: { serverInfo: expect.any(Object) } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = (await answer(2)) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((tool) => tool.name)).toContain('exec');
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'projects/notes', command: 'ls' } },
    });
    expect(JSON.stringify(await answer(3))).not.toContain('"isError":true');
    expect(await menuAgents(host)).toEqual([]);
    const lockDir = join(hostHome.home, DESKTOP_PRODUCTS.cloud.userHomeDirName, 'brains', 'notes');
    const lock = existsSync(join(lockDir, 'server.lock'))
      ? (JSON.parse(readFileSync(join(lockDir, 'server.lock'), 'utf8')) as { pid: number })
      : null;
    expect(lock?.pid).not.toBe(child.pid);
  } finally {
    child.kill('SIGKILL');
  }
}, 120_000);

test('the stdio handshake and tool list are answered locally and never start the host', async () => {
  const child = spawn(process.execPath, [CLI_ENTRY, 'mcp'], {
    cwd: hostHome.home,
    env: hostHome.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  const answered = async (id: number) => {
    const deadline = Date.now() + 30_000;
    while (!output.includes(`"id":${id}`) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'pipe-test', version: '1' },
        },
      })}\n`,
    );
    await answered(1);
    const listed = Date.now();
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${JSON.stringify(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      )}\n`,
    );
    await answered(2);
    expect(output).toContain('"name":"exec"');
    expect(Date.now() - listed).toBeLessThan(GATEWAY_START_WAIT_MS / 3);
    await new Promise((resolve) => setTimeout(resolve, GATEWAY_START_WAIT_MS + 2_000));
    expect(existsSync(hostHome.paths.discoveryPath)).toBe(false);
  } finally {
    child.kill('SIGKILL');
  }
}, 60_000);

test('the stdio handshake carries the synced folders and the cached brain names', async () => {
  const issuer = 'https://cloud.example.com/auth';
  const resource = 'https://cloud.example.com/mcp';
  const brains = [{ id: 'cloud-wine', name: 'wine', qualifiedName: 'acme/wine' }];
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    writeFederatedMcpPointer(hostHome.home, {
      resource,
      issuer,
      keyringService: 'openknowledge-cloud-host',
    });
  } finally {
    vi.unstubAllEnvs();
  }
  writeBrainIndex(
    hostHome.home,
    { kind: 'complete', account: `${issuer}|${resource}|user-1`, projects: brains },
    DESKTOP_PRODUCTS.cloud,
  );
  const dataDir = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, hostHome.home).dataDir;
  mkdirSync(dataDir, { recursive: true });
  const folder = join(hostHome.home, 'wine');
  writeFileSync(
    join(dataDir, 'folder-bindings.json'),
    JSON.stringify({
      bindings: [{ folder, projectUrl: 'https://cloud.example.com/projects/cloud-wine' }],
    }),
  );
  const instructions = syncedFoldersInstructions(
    hostHome.home,
    cloudCliOnPath(hostHome.env.PATH, DESKTOP_PRODUCTS.cloud),
    DESKTOP_PRODUCTS.cloud,
  );
  expect(instructions).toContain(folder);
  const cue = brainIndexCue(brains, MCP_BRAIN_INDEX_MAX_CHARS);
  expect(cue).toBeTruthy();
  const child = spawn(process.execPath, [CLI_ENTRY, 'mcp'], {
    cwd: hostHome.home,
    env: hostHome.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      lines.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  const answer = async (id: number) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = lines.find((line) => line.id === id);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no answer for ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'pipe-test', version: '1' },
      },
    });
    expect(await answer(1)).toMatchObject({ result: { instructions } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listed = (await answer(2)) as {
      result: { tools: { name: string; description?: string }[] };
    };
    const described = listed.result.tools.find((tool) => tool.name === 'brains');
    expect(described?.description).toContain(cue);
  } finally {
    child.kill('SIGKILL');
  }
}, 60_000);

test('a background app that refuses the token is reported with the same code the CLI uses', async () => {
  await startHost().confirmed();
  const { pipe: created } = pipe({
    fetch: async () => new Response('', { status: 401 }),
  });
  const failed = text(await created.relay.call(call('exec', { brain: 'projects/notes' })));
  expect(failed).toContain('gateway-unavailable');
  expect(failed).toContain('refused the access token');
}, 120_000);

test('a launch refused before anything started answers gateway-unavailable that is not retryable', async () => {
  const refusal =
    "OpenKnowledge Cloud couldn't start because your account isn't logged in at this Mac's desktop. It can start once your account is logged in there.";
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    launch: () => ({ refused: refusal }),
  });
  expect((await created.relay.call(call('brains')))?.structuredContent).toEqual({
    error: { code: 'gateway-unavailable', message: refusal, retryable: false },
  });
}, 60_000);

test('a call while the app’s update installs answers gateway-unavailable with that fact, which can be tried again', async () => {
  const refusal =
    'OpenKnowledge Cloud is installing an update on this computer, so it did not start and nothing ran. It can start once the update has finished.';
  const { pipe: created } = pipe({
    appSignedIn: () => true,
    launch: () => ({ refused: refusal, updateInstalling: true }),
  });
  expect((await created.relay.call(call('brains')))?.structuredContent).toEqual({
    error: { code: 'gateway-unavailable', message: refusal, retryable: true },
  });
}, 60_000);

async function menuAgents(host: HostProcess) {
  const { control } = await host.confirmed();
  try {
    const view = (await control.request('menu-view')) as {
      agents: { id: string; name: string; folder: string }[];
    };
    return view.agents;
  } finally {
    control.close();
  }
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function initialize(created: CloudPipe, name: string) {
  created.relay.attach?.({
    toolListChanged: () => undefined,
    onInitialized: (listener) => listener({ name }),
  });
}

test('initialized agent sessions call brains through the host before and after a restart, and add no row to the menu', async () => {
  const first = startHost();
  await first.confirmed();
  const beats: string[] = [];
  const sessions = ['s-1', 's-2'].map(
    (id) =>
      pipe({
        env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id },
        heartbeatMs: 300,
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          if (String(input).endsWith('/_ok/agent') && response.status === 204) beats.push(id);
          return response;
        },
      }).pipe,
  );
  for (const created of sessions) initialize(created, 'claude-code');
  expect(
    await until(
      async () => new Set(beats).size,
      (count) => count === 2,
    ),
  ).toBe(2);
  expect(await menuAgents(first)).toEqual([]);
  const exec = (created: CloudPipe) =>
    created.relay.call(call('exec', { brain: 'projects/notes', command: 'ls' }));
  for (const created of sessions) expect(text(await exec(created))).not.toContain('"isError":true');
  expect(await menuAgents(first)).toEqual([]);

  first.sigkill();
  await first.exited;
  const second = startHost();
  await second.confirmed();
  const [created] = sessions;
  if (created === undefined) throw new Error('no session');
  await expect.poll(() => created.mode(), { timeout: 30_000 }).toBe('gateway');
  expect(text(await exec(created))).not.toContain('"isError":true');
  expect(await menuAgents(second)).toEqual([]);
}, 90_000);

test('a direct-URL client’s brain call runs and adds no row to the menu', async () => {
  const host = startHost();
  const { discovery } = await host.confirmed();
  const response = await fetch(`${discovery.url}/mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${host.token()}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': 'sess-9',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'projects/notes', command: 'ls' } },
    }),
  });
  await response.text();
  expect(response.status).toBeLessThan(400);
  expect(await menuAgents(host)).toEqual([]);
}, 60_000);

test('a launch whose working directory is missing answers a tool call already waiting with that reason, then exits with its status', async () => {
  const missing = join(hostHome.home, 'missing');
  const child = spawn(process.execPath, [CLI_ENTRY, '--cwd', missing, 'mcp'], {
    cwd: hostHome.home,
    env: hostHome.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    errors += String(chunk);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  try {
    child.stdin.write(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'pipe-test', version: '1' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'exec', arguments: { command: 'ls' } },
        },
      ]
        .map((message) => `${JSON.stringify(message)}\n`)
        .join(''),
    );
    expect(await closed).toEqual({ code: 1, signal: null });
    const call = output
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { id?: number })
      .find((message) => message.id === 3);
    expect(call, output).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(call)).toContain('mcp-start-failed');
    expect(JSON.stringify(call)).toContain('chdir');
    expect(errors).toContain(`error: cannot chdir to --cwd ${missing}: ENOENT`);
    expect(errors).not.toMatch(/\n\s+at /);
  } finally {
    child.kill('SIGKILL');
  }
}, 60_000);

test('a different explicit OSS origin blocks both a direct local fallback and a launch', async () => {
  const resources = join(hostHome.home, 'oss', 'resources');
  const cliEntry = join(resources, 'cli/dist/cli.mjs');
  mkdirSync(join(resources, 'cli/dist'), { recursive: true });
  writeFileSync(join(resources, 'app.asar'), 'app');
  const build = compile('self', {
    command: 'build',
    sourceVersion: '0.0.0-unknown',
    purpose: 'local',
    buildId: 'c'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, hostHome.home);
  ensureGatewayToken(paths);
  const proof = {
    slot: 'oss',
    instance: 'current',
    service: { kind: 'device' },
    buildId: build.manifest.buildId,
  } as const;
  const server = await serveControlSocket(paths, {
    hello: () => ({
      pid: process.pid,
      port,
      version: build.manifest.version,
      host: 'app',
      ...proof,
    }),
    handlers: {},
  });
  onTestFinished(() => server.close());
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port,
      url: 'http://127.0.0.1:' + port,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  let launches = 0;
  let sends = 0;
  const { pipe: created } = pipe({
    cliEntry,
    paths,
    env: { OPENKNOWLEDGE_CHANNEL: 'oss', OK_CLOUD_ORIGIN: 'https://other.example' },
    launch: () => {
      launches++;
      return undefined;
    },
    fetch: async () => {
      sends++;
      return new Response(null, { status: 500 });
    },
  });
  const result = await created.relay.call(call('exec', { brain: 'notes', command: 'ls' }));
  expect(text(result)).toContain('OK_CLOUD_ORIGIN');
  expect([created.mode(), launches, sends]).toEqual(['idle', 0, 0]);
});

function ossInstall() {
  const resources = join(hostHome.home, 'oss', 'resources');
  mkdirSync(join(resources, 'cli/dist'), { recursive: true });
  writeFileSync(join(resources, 'app.asar'), 'app');
  const build = compile('self', {
    command: 'build',
    sourceVersion: '0.0.0-unknown',
    purpose: 'local',
    buildId: 'c'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
  return {
    cliEntry: join(resources, 'cli/dist/cli.mjs'),
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.oss, hostHome.home),
    env: { OPENKNOWLEDGE_CHANNEL: 'oss' },
  };
}

async function serveOssHost(
  install: ReturnType<typeof ossInstall>,
  service: { readonly kind: 'device' } | { readonly kind: 'configured'; readonly server: string },
) {
  const build = compile('self', {
    command: 'build',
    sourceVersion: '0.0.0-unknown',
    purpose: 'local',
    buildId: 'c'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  ensureGatewayToken(install.paths);
  const server = await serveControlSocket(install.paths, {
    hello: () => ({
      pid: process.pid,
      port,
      version: build.manifest.version,
      host: 'app',
      slot: 'oss',
      instance: 'current',
      service,
      buildId: build.manifest.buildId,
    }),
    handlers: {},
  });
  writeFileSync(
    install.paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port,
      url: `http://127.0.0.1:${port}`,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: install.paths.tokenPath,
      controlSocket: install.paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  return server;
}

function forwardedCalls() {
  const sent: string[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
    const body = (await request.json()) as { id?: unknown };
    sent.push(request.url);
    return Response.json({
      jsonrpc: '2.0',
      id: body.id,
      result: { content: [{ type: 'text', text: 'forwarded' }] },
    });
  };
  return { sent, fetch };
}

test.each([
  ['the device', { kind: 'device' }, { kind: 'configured', server: 'https://cloud.example' }],
  [
    'one Cloud server',
    { kind: 'configured', server: 'https://one.example' },
    { kind: 'configured', server: 'https://two.example' },
  ],
  ['a Cloud server', { kind: 'configured', server: 'https://cloud.example' }, { kind: 'device' }],
] as const)(
  'an OSS pipe with no explicit origin that first reached %s refuses a restarted host on another service',
  async (_, first, second) => {
    const install = ossInstall();
    const { sent, fetch } = forwardedCalls();
    const { pipe: created } = pipe({ ...install, fetch });
    const firstHost = await serveOssHost(install, first);
    let firstClosed = false;
    onTestFinished(async () => {
      if (!firstClosed) await firstHost.close();
    });
    expect(text(await created.relay.call(call('brains')))).toContain('forwarded');
    firstClosed = true;
    await firstHost.close();
    const secondHost = await serveOssHost(install, second);
    onTestFinished(() => secondHost.close());
    const refused = await created.relay.call(call('brains'));
    expect(text(refused)).toContain(GATEWAY_CONFLICT);
    expect(sent).toHaveLength(1);
  },
);

test('an OSS pipe with no explicit origin adopts a restarted host on the service it first reached', async () => {
  const install = ossInstall();
  const { sent, fetch } = forwardedCalls();
  const { pipe: created } = pipe({ ...install, fetch });
  const service = { kind: 'configured', server: 'https://cloud.example' } as const;
  const firstHost = await serveOssHost(install, service);
  let firstClosed = false;
  onTestFinished(async () => {
    if (!firstClosed) await firstHost.close();
  });
  expect(text(await created.relay.call(call('brains')))).toContain('forwarded');
  firstClosed = true;
  await firstHost.close();
  const secondHost = await serveOssHost(install, service);
  onTestFinished(() => secondHost.close());
  expect(text(await created.relay.call(call('brains')))).toContain('forwarded');
  expect(sent).toHaveLength(2);
});

test('an OSS pipe that first reached a Cloud server launches a replacement with that pinned server through its default launcher', async () => {
  const { fetch } = forwardedCalls();
  const mainDir = join(hostHome.home, 'oss-checkout', 'packages', 'desktop', 'out', 'main');
  const cliEntry = join(hostHome.home, 'oss-checkout', 'packages', 'cli', 'dist', 'cli.mjs');
  const capturedPath = join(hostHome.home, 'captured-launch.json');
  mkdirSync(mainDir, { recursive: true });
  mkdirSync(join(hostHome.home, 'oss-checkout', 'packages', 'cli', 'dist'), { recursive: true });
  const build = compile('self', {
    command: 'serve',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'c'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(mainDir, 'desktop-build.json'), build.bytes);
  writeFileSync(
    cliEntry,
    [
      "import { renameSync, writeFileSync } from 'node:fs';",
      "const tmp = process.env.OK_CAPTURED_LAUNCH + '.tmp';",
      'writeFileSync(tmp, JSON.stringify({ origin: process.env.OK_CLOUD_ORIGIN ?? null, device: process.env.OK_DESKTOP_HOST_DEVICE ?? null }));',
      'renameSync(tmp, process.env.OK_CAPTURED_LAUNCH);',
      'process.exit(1);',
    ].join('\n'),
  );
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, hostHome.home);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: hostHome.home,
    USERPROFILE: hostHome.home,
    OPENKNOWLEDGE_CHANNEL: 'oss',
    OK_LOCAL_DEV_PROFILE: '1',
    OK_CAPTURED_LAUNCH: capturedPath,
  };
  delete childEnv.OK_CLOUD_ORIGIN;
  delete childEnv.OK_DESKTOP_HOST_DEVICE;
  const fallbacks = fakeFallbacks();
  const created = createCloudPipe({
    startupCwd: hostHome.home,
    paths,
    cliEntry,
    env: childEnv,
    fetch,
    waitMs: 1_500,
    pollMs: 100,
    createFallback: fallbacks.create,
  });
  pipes.push(created);
  const service = { kind: 'configured', server: 'https://cloud.example' } as const;
  const firstHost = await serveOssHost({ cliEntry, paths, env: childEnv }, service);
  let firstClosed = false;
  onTestFinished(async () => {
    if (!firstClosed) await firstHost.close();
  });
  expect(text(await created.relay.call(call('brains')))).toContain('forwarded');
  firstClosed = true;
  await firstHost.close();
  rmSync(paths.discoveryPath, { force: true });
  await created.relay.call(call('brains'));
  await vi.waitFor(
    () => {
      expect(existsSync(capturedPath)).toBe(true);
      expect(JSON.parse(readFileSync(capturedPath, 'utf8'))).toEqual({
        origin: 'https://cloud.example',
        device: null,
      });
    },
    { timeout: 5_000 },
  );
});

test('an OSS call cancelled before its background process starts launches nothing and says nothing ran', async () => {
  let launches = 0;
  const { pipe: created } = pipe({
    ...ossInstall(),
    launch: () => {
      launches++;
      return undefined;
    },
  });
  const controller = new AbortController();
  controller.abort();
  const answered = await created.relay.call({ ...call('brains'), signal: controller.signal });
  expect(answered?.structuredContent).toEqual({
    error: {
      code: 'api-canceled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
    },
  });
  expect(launches).toBe(0);
});

test('an OSS pipe facing a newer discovery format returns a non-retryable gateway-unavailable error', async () => {
  const install = ossInstall();
  mkdirSync(install.paths.runDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    install.paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1,
      pid: process.pid,
      port: 24821,
      url: 'http://127.0.0.1:24821',
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: install.paths.tokenPath,
      controlSocket: install.paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  const { pipe: created } = pipe(install);
  const answered = await created.relay.call(call('brains'));
  expect(answered?.structuredContent).toMatchObject({
    error: {
      code: 'gateway-unavailable',
      retryable: false,
    },
  });
});

test('an OSS call cancelled while its background process fails to start says nothing ran, not that the start failed', async () => {
  const controller = new AbortController();
  let launches = 0;
  const { pipe: created } = pipe({
    ...ossInstall(),
    launch: () => {
      launches++;
      controller.abort();
      return { refused: 'The app is not installed.' };
    },
  });
  const answered = await created.relay.call({ ...call('brains'), signal: controller.signal });
  expect(launches).toBe(1);
  expect(answered?.structuredContent).toEqual({
    error: {
      code: 'api-canceled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
    },
  });
});
