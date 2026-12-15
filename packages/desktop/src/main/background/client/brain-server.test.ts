import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  type BrainServerReady,
  backgroundHostPaths,
  CANCEL_BRAIN_SERVER_START_REQUEST,
  type ControlHandler,
  type ControlProgress,
  type ControlServer,
  connectControlSocket,
  ensurePrivateRunDir,
  LEAVE_BRAIN_SERVER_START_REQUEST,
  LOCATE_BRAIN_REQUEST,
  START_BRAIN_SERVER_REQUEST,
  type StartBrainServerRequest,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type BrainServerConnection,
  type BrainServerControl,
  createBrainServerClient,
} from './brain-server.ts';

const request: StartBrainServerRequest = {
  mode: 'start-or-reuse',
  waiterId: 'window-1',
  target: { kind: 'folder', folder: '/work/notes' },
  serverOptions: { reactShellDistDir: '/app/renderer', terminalAuthAvailable: true },
};

const ready: BrainServerReady = {
  kind: 'ready',
  outcome: 'started',
  storage: 'folder',
  folder: '/work/notes',
  lockDir: '/state/folders/abc/.openknowledge/local',
  projectId: '6f1c2a9e-3b7d-4c5e-9a1f-2d3e4f5a6b7c',
  server: {
    pid: 4242,
    port: 51234,
    url: 'http://127.0.0.1:51234',
    apiOrigin: 'http://127.0.0.1:51234',
    collabUrl: 'ws://127.0.0.1:51234/collab',
    startedAt: '2026-11-12T04:00:00.000Z',
    kind: 'interactive',
    channel: 'dev',
    capabilities: ['http', 'ws', 'ui'],
    runtimeVersion: '1.2.3',
    protocolVersion: 7,
  },
  waitedMs: 812,
};

const databaseMissing = {
  kind: 'failed',
  failure: {
    kind: 'project-database-missing',
    message: 'The brain database is missing.',
    databasePath: '/state/projects/notes.sqlite',
  },
} as const;

const brainId = '6f1c2a9e-3b7d-4c5e-9a1f-2d3e4f5a6b7c';

const folderMissing = {
  kind: 'failed',
  failure: {
    kind: 'project-folder-missing',
    message:
      'The folder /work/notes, where this brain was last opened, is missing; if it moved, open it in OpenKnowledge from its new location to reconnect its brain.',
    folder: '/work/notes',
  },
} as const;

const folderChanged = {
  kind: 'failed',
  failure: {
    kind: 'project-folder-changed',
    message:
      "The folder /work/notes, where this brain was last opened, no longer holds it; if the brain's folder moved, open it in OpenKnowledge from its new location to reconnect it.",
    folder: '/work/notes',
  },
} as const;

const silent = { info: () => undefined, warn: () => undefined };

interface MetricPoint {
  readonly instrument: string;
  readonly value: number;
  readonly attributes: Readonly<Record<string, unknown>>;
}

function recordingMeter() {
  const points: MetricPoint[] = [];
  const instrument = (name: string) => {
    const push = (value: number, attributes: Readonly<Record<string, unknown>> = {}) => {
      points.push({ instrument: name, value, attributes });
    };
    return { add: push, record: push };
  };
  return { points, meter: { createCounter: instrument, createHistogram: instrument } };
}

let home: string;
let paths: BackgroundHostPaths;
let teardown: (() => Promise<void>)[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-psc-'));
  chmodSync(home, 0o700);
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.dev, home);
  ensurePrivateRunDir(paths);
  teardown = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const step of teardown.reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

async function backgroundProcess(handlers: Readonly<Record<string, ControlHandler>>) {
  const server: ControlServer = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 24820, version: 'test', host: 'app' }),
    handlers,
  });
  teardown.push(() => server.close());
  const control = await connectControlSocket(paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  const closed = new Promise<void>((resolve) => control.onClose(resolve));
  teardown.push(async () => {
    control.close();
    await closed;
  });
  return { server, control };
}

function connected(control: BrainServerControl): () => Promise<BrainServerConnection> {
  return async () => ({ kind: 'connected', control });
}

describe('the brain server client', () => {
  test.each([
    { name: 'a ready reply', reply: ready, expected: ready },
    { name: 'a failure this app knows', reply: databaseMissing, expected: databaseMissing },
    { name: 'a recorded folder that is gone', reply: folderMissing, expected: folderMissing },
    {
      name: 'a recorded folder that holds something else',
      reply: folderChanged,
      expected: folderChanged,
    },
  ])('$name reaches the caller as the background process read it', async ({ reply, expected }) => {
    const received: unknown[] = [];
    const { control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: (params) => {
        received.push(params);
        return reply;
      },
    });
    const brainServers = createBrainServerClient({
      connect: connected(control),
      logger: silent,
      meter: () => recordingMeter().meter,
    });
    expect(await brainServers.start(request)).toEqual(expected);
    expect(received).toEqual([request]);
  });

  test.each<{
    readonly name: string;
    readonly handlers: Readonly<Record<string, ControlHandler>>;
    readonly failure: Readonly<Record<string, unknown>>;
  }>([
    {
      name: 'an older background process that does not know the request',
      handlers: {},
      failure: { kind: 'background-outdated' },
    },
    {
      name: 'a background process whose start throws',
      handlers: {
        [START_BRAIN_SERVER_REQUEST]: () => {
          throw new Error('The supervisor lost its record.');
        },
      },
      failure: {
        kind: 'background-refused',
        code: 'failed',
        message: 'The supervisor lost its record.',
      },
    },
    {
      name: 'a reply whose known failure kind lacks its fields',
      handlers: {
        [START_BRAIN_SERVER_REQUEST]: () => ({
          kind: 'failed',
          failure: { kind: 'project-database-missing', message: 'missing' },
        }),
      },
      failure: { kind: 'reply-unreadable' },
    },
  ])('$name is answered as a typed failure', async ({ handlers, failure }) => {
    const { control } = await backgroundProcess(handlers);
    const brainServers = createBrainServerClient({
      connect: connected(control),
      logger: silent,
      meter: () => recordingMeter().meter,
    });
    expect(await brainServers.start(request)).toMatchObject({ kind: 'failed', failure });
  });

  test.each([
    ['stable', 'OpenKnowledge'],
    ['beta', 'OpenKnowledge Beta'],
    ['cloud', 'OpenKnowledge Cloud'],
  ])(
    'on %s, an older background process tells the person to quit %s and open it again',
    async (channel, productName) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const { control } = await backgroundProcess({});
      const brainServers = createBrainServerClient({
        connect: connected(control),
        logger: silent,
        meter: () => recordingMeter().meter,
      });
      expect(await brainServers.start(request)).toMatchObject({
        kind: 'failed',
        failure: {
          kind: 'background-outdated',
          message: `The background process running now is too old to open brains. Quit ${productName}, open it again, and try again.`,
        },
      });
    },
  );

  test('a start whose background process goes away while it waits is answered as disconnected', async () => {
    const received = Promise.withResolvers<void>();
    const { server, control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: () => {
        received.resolve();
        return new Promise(() => undefined);
      },
    });
    const brainServers = createBrainServerClient({
      connect: connected(control),
      logger: silent,
      meter: () => recordingMeter().meter,
    });
    const started = brainServers.start(request);
    await received.promise;
    await server.close();
    expect(await started).toMatchObject({
      kind: 'failed',
      failure: { kind: 'background-disconnected' },
    });
  });

  test('cancel stops a start the background process is running, and a cancel after it ended reaches nothing', async () => {
    const received = Promise.withResolvers<void>();
    const outcome = Promise.withResolvers<unknown>();
    const cancels: unknown[] = [];
    const canceled = { kind: 'failed', failure: { kind: 'canceled', message: 'Canceled.' } };
    const { control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: () => {
        received.resolve();
        return outcome.promise;
      },
      [CANCEL_BRAIN_SERVER_START_REQUEST]: (params) => {
        cancels.push(params);
        outcome.resolve(canceled);
        return { kind: 'canceling' };
      },
    });
    const brainServers = createBrainServerClient({
      connect: connected(control),
      logger: silent,
      meter: () => recordingMeter().meter,
    });
    const started = brainServers.start(request);
    await received.promise;
    expect(await brainServers.cancel(request.waiterId)).toEqual({ kind: 'canceling' });
    expect(await started).toEqual(canceled);
    expect(cancels).toEqual([{ waiterId: request.waiterId }]);
    expect(await brainServers.cancel(request.waiterId)).toEqual({ kind: 'not-waiting' });
    expect(cancels).toHaveLength(1);
  });

  test("cancel while the background process is still being reached ends only that window's start before it is sent", async () => {
    const starts: unknown[] = [];
    const { control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: (params) => {
        starts.push(params);
        return ready;
      },
    });
    const reached = Promise.withResolvers<BrainServerConnection>();
    const brainServers = createBrainServerClient({
      connect: () => reached.promise,
      logger: silent,
      meter: () => recordingMeter().meter,
    });
    const other = { ...request, waiterId: 'window-2' };
    const started = brainServers.start(request);
    const staying = brainServers.start(other);
    expect(await brainServers.cancel(request.waiterId)).toEqual({ kind: 'canceling' });
    expect(await started).toMatchObject({ kind: 'failed', failure: { kind: 'canceled' } });
    reached.resolve({ kind: 'connected', control });
    expect(await staying).toEqual(ready);
    expect(starts).toEqual([other]);
  });

  test('leave ends a window wait without counting the start a failure, and a leave after it ended reaches nothing', async () => {
    const received = Promise.withResolvers<void>();
    const outcome = Promise.withResolvers<unknown>();
    const leaves: unknown[] = [];
    const canceled = { kind: 'failed', failure: { kind: 'canceled', message: 'Canceled.' } };
    const { control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: () => {
        received.resolve();
        return outcome.promise;
      },
      [LEAVE_BRAIN_SERVER_START_REQUEST]: (params) => {
        leaves.push(params);
        outcome.resolve(canceled);
        return { kind: 'left' };
      },
    });
    const { points, meter } = recordingMeter();
    const brainServers = createBrainServerClient({
      connect: connected(control),
      logger: silent,
      meter: () => meter,
    });
    const started = brainServers.start(request);
    await received.promise;
    expect(await brainServers.leave(request.waiterId)).toEqual({ kind: 'left' });
    expect(await started).toEqual(canceled);
    expect(leaves).toEqual([{ waiterId: request.waiterId }]);
    expect(points).toContainEqual({
      instrument: 'ok.project_server.starts',
      value: 1,
      attributes: { 'ok.project_server.outcome': 'left', 'ok.project_server.storage': 'folder' },
    });
    expect(points.filter((point) => point.instrument === 'ok.project_server.failures')).toEqual([]);
    expect(await brainServers.leave(request.waiterId)).toEqual({ kind: 'not-waiting' });
    expect(leaves).toHaveLength(1);
  });

  test.each([
    { end: 'leave', request: LEAVE_BRAIN_SERVER_START_REQUEST, reply: { kind: 'left' } },
    { end: 'cancel', request: CANCEL_BRAIN_SERVER_START_REQUEST, reply: { kind: 'canceling' } },
  ] as const)(
    'each start call hears only its own import progress, and a window that ends its wait with $end hears none after, even a snapshot already on its way',
    async ({ end, request: endRequest, reply }) => {
      const senders = new Map<string, ControlProgress>();
      const outcomes = new Map<string, PromiseWithResolvers<unknown>>();
      const snapshot = (done: number) =>
        ({
          projectId: '00000000-0000-4000-8000-000000000011',
          phase: 'importing',
          done,
          total: 40,
        }) as const;
      const canceled = { kind: 'failed', failure: { kind: 'canceled', message: 'Canceled.' } };
      const { control } = await backgroundProcess({
        [START_BRAIN_SERVER_REQUEST]: (params, _connection, progress) => {
          const waiterId = String(params.waiterId);
          senders.set(waiterId, progress);
          progress(snapshot(waiterId === 'window-1' ? 1 : 2));
          const outcome = Promise.withResolvers<unknown>();
          outcomes.set(waiterId, outcome);
          return outcome.promise;
        },
        [endRequest]: (params) => {
          senders.get(String(params.waiterId))?.(snapshot(11));
          senders.get('window-2')?.(snapshot(12));
          outcomes.get(String(params.waiterId))?.resolve(canceled);
          return reply;
        },
      });
      const brainServers = createBrainServerClient({
        connect: connected(control),
        logger: silent,
        meter: () => recordingMeter().meter,
      });
      const heard = { 'window-1': [] as unknown[], 'window-2': [] as unknown[] };
      const first = brainServers.start(request, {
        onImportProgress: (progress) => heard['window-1'].push(progress),
      });
      const second = brainServers.start(
        { ...request, waiterId: 'window-2' },
        { onImportProgress: (progress) => heard['window-2'].push(progress) },
      );
      await expect
        .poll(() => heard)
        .toEqual({ 'window-1': [snapshot(1)], 'window-2': [snapshot(2)] });
      expect(await brainServers[end](request.waiterId)).toEqual(reply);
      expect(await first).toEqual(canceled);
      outcomes.get('window-2')?.resolve(ready);
      expect(await second).toEqual(ready);
      expect(heard).toEqual({
        'window-1': [snapshot(1)],
        'window-2': [snapshot(2), snapshot(12)],
      });
    },
  );

  test.each([
    { kind: 'folder', folder: '/work/notes' },
    { kind: 'not-found' },
    { kind: 'unreadable' },
  ])(
    'where a brain lives, $kind, reaches the caller as the background process read it',
    async (reply) => {
      const received: unknown[] = [];
      const { control } = await backgroundProcess({
        [LOCATE_BRAIN_REQUEST]: (params) => {
          received.push(params);
          return reply;
        },
      });
      const brainServers = createBrainServerClient({
        connect: connected(control),
        logger: silent,
        meter: () => recordingMeter().meter,
      });
      expect(await brainServers.locate(brainId)).toEqual(reply);
      expect(received).toEqual([{ projectId: brainId }]);
    },
  );

  test.each<{
    readonly name: string;
    readonly connection: (control: BrainServerControl) => () => Promise<BrainServerConnection>;
    readonly handlers: Readonly<Record<string, ControlHandler>>;
    readonly failure: Readonly<Record<string, unknown>>;
  }>([
    {
      name: 'a background process that cannot be reached',
      connection: () => async () => ({
        kind: 'unavailable',
        status: 'could-not-start',
        message: 'The background process is not running.',
      }),
      handlers: {},
      failure: { kind: 'background-unavailable', status: 'could-not-start' },
    },
    {
      name: 'an older background process that does not know the request',
      connection: connected,
      handlers: {},
      failure: { kind: 'background-outdated' },
    },
    {
      name: 'a reply of a kind this app does not know',
      connection: connected,
      handlers: { [LOCATE_BRAIN_REQUEST]: () => ({ kind: 'synced-elsewhere' }) },
      failure: { kind: 'reply-unreadable' },
    },
  ])(
    'asking where a project lives from $name is a failure, never a project with no folder',
    async ({ connection, handlers, failure }) => {
      const { control } = await backgroundProcess(handlers);
      const brainServers = createBrainServerClient({
        connect: connection(control),
        logger: silent,
        meter: () => recordingMeter().meter,
      });
      expect(await brainServers.locate(brainId)).toMatchObject({
        kind: 'failed',
        failure,
      });
    },
  );

  test('each start is counted by outcome and storage, each failure by kind, and each wait split into reaching the background process and the start', async () => {
    let at = 0;
    const replies: unknown[] = [ready, databaseMissing];
    const { control } = await backgroundProcess({
      [START_BRAIN_SERVER_REQUEST]: () => {
        at += 45;
        return replies.shift();
      },
    });
    let connection: BrainServerConnection = { kind: 'connected', control };
    const { points, meter } = recordingMeter();
    const brainServers = createBrainServerClient({
      connect: async () => {
        at += 15;
        return connection;
      },
      logger: silent,
      meter: () => meter,
      now: () => at,
    });
    const byId = { ...request, target: { kind: 'id', projectId: brainId } } as const;
    await brainServers.start(request);
    await brainServers.start(byId);
    connection = {
      kind: 'unavailable',
      status: 'could-not-start',
      message: 'The background process is not running.',
    };
    await brainServers.start(request);
    const outcome = 'ok.project_server.outcome';
    const storage = 'ok.project_server.storage';
    const phase = 'ok.project_server.wait_phase';
    const kind = 'ok.project_server.failure_kind';
    const starts = 'ok.project_server.starts';
    const failures = 'ok.project_server.failures';
    const waits = 'ok.project_server.wait_ms';
    const expected: MetricPoint[] = [
      { instrument: starts, value: 1, attributes: { [outcome]: 'started', [storage]: 'folder' } },
      { instrument: waits, value: 15, attributes: { [phase]: 'background', [outcome]: 'started' } },
      { instrument: waits, value: 45, attributes: { [phase]: 'start', [outcome]: 'started' } },
      { instrument: starts, value: 1, attributes: { [outcome]: 'failed' } },
      { instrument: waits, value: 15, attributes: { [phase]: 'background', [outcome]: 'failed' } },
      { instrument: waits, value: 45, attributes: { [phase]: 'start', [outcome]: 'failed' } },
      {
        instrument: failures,
        value: 1,
        attributes: { [kind]: 'project-database-missing' },
      },
      { instrument: starts, value: 1, attributes: { [outcome]: 'failed', [storage]: 'folder' } },
      { instrument: waits, value: 15, attributes: { [phase]: 'background', [outcome]: 'failed' } },
      {
        instrument: failures,
        value: 1,
        attributes: {
          [kind]: 'background-unavailable',
          [storage]: 'folder',
          'ok.project_server.background_status': 'could-not-start',
        },
      },
    ];
    const canonical = (point: MetricPoint) =>
      JSON.stringify([point.instrument, point.value, Object.entries(point.attributes).sort()]);
    expect(points.map(canonical).sort()).toEqual(expected.map(canonical).sort());
  });
});
