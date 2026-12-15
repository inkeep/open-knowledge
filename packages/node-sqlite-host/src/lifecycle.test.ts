import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { Agent, createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ProblemTypeSchema } from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { getLogger, toBroadcasterKey } from '@inkeep/openknowledge-server';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { bootNodeBrain, composeNodeBrain, type NodeBrain, startNodeBrain } from './boot.ts';
import { asCli } from './connection-type.test-helper.ts';
import { attachNodeBrain, listenNodeBrain } from './listener.ts';
import { nativeBindingFor } from './native-binding.ts';
import { closeHttpServer, ShutdownTimeoutError } from './shutdown.ts';
import { localTokenResolver } from './token-resolver.ts';
import { documentAt, writeDocumentAt } from './write-document.test-helper.ts';

const brainId = '12345678-1234-4234-8234-123456789012';
const principalResolver = localTokenResolver('local-secret', 'local-user');
const hosts: Pick<NodeBrain, 'close'>[] = [];
const directories: string[] = [];

afterEach(async () => {
  const testDirectories = directories.splice(0);
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(testDirectories.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function databasePath() {
  const directory = await mkdtemp(join(tmpdir(), 'project-lifecycle-'));
  directories.push(directory);
  return join(directory, 'project.sqlite');
}

async function start(databasePath: string, port?: number) {
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId,
    principalResolver,
    port,
  });
  hosts.push(host);
  return host;
}

test('close is idempotent and each restart is a new server instance', async () => {
  const path = await databasePath();
  const first = await start(path);
  const close = first.close();
  expect(first.close()).toBe(close);
  await close;
  const second = await start(path);
  expect(second.brainId).toBe(brainId);
  expect(new Set([brainId, first.serverInstanceId, second.serverInstanceId]).size).toBe(3);
  await second.close();
});

test('reopening a legacy brain with its earlier accepted spelling keeps the stored identity', async () => {
  const options = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    principalResolver,
  };
  const storedId = '6c1f7a0e-1111-4222-8333-444455556666';
  const brainUrl = `http://127.0.0.1/v1/brains/${storedId}`;
  const headers = { authorization: 'Bearer local-secret' };
  const first = await startNodeBrain({ ...options, brainId: storedId });
  const document = await documentAt(brainUrl, 'kept.md', {
    headers,
    send: (url, init) => first.fetch(new Request(url, init)),
  }).finally(() => first.close());
  expect(document.found).toBe(true);

  const reopened = await startNodeBrain({ ...options, brainId: ` ${storedId.toUpperCase()} ` });
  hosts.push(reopened);
  expect(reopened.brainId).toBe(storedId);
  await expect(
    documentAt(brainUrl, 'kept.md', {
      headers,
      create: false,
      send: (url, init) => reopened.fetch(new Request(url, init)),
    }),
  ).resolves.toEqual(document);
});

test('a second host is refused without interrupting the live writer', async () => {
  const path = await databasePath();
  const first = await start(path);
  await expect(start(path)).rejects.toThrow('held by another live holder');
  const response = await fetch(`${first.url}/api/create-page`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ path: 'still-live.md' }),
  });
  expect(response.status, await response.text()).toBe(200);
  await first.close();
  await expect(start(path)).resolves.toMatchObject({ brainId });
});

test('listener startup failure releases storage ownership for immediate retry', async () => {
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const path = await databasePath();
  try {
    await expect(start(path, address.port)).rejects.toThrow('EADDRINUSE');
    await expect(start(path)).resolves.toMatchObject({ brainId });
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupied.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('malformed upgrade does not prevent subsequent HTTP requests', async () => {
  const host = await start(await databasePath());
  const socket = connect(Number(new URL(host.url).port), '127.0.0.1');
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  socket.write(
    'GET /collab HTTP/1.1\r\nHost: [\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  );
  await closed;
  const response = await fetch(`${host.url}/api/server-info`, {
    headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer local-secret' },
  });
  expect(response.status).toBe(200);
});

test('a named brain advertises neither local files, local Git nor search, and serves its link graph', async () => {
  const host = await start(await databasePath());
  const response = await fetch(`${host.url}/api/server-info`, {
    headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer local-secret' },
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({
    brainCapabilities: { localFs: false, localGit: false },
    linkGraph: true,
    search: { query: false },
  });
  expect(body).not.toHaveProperty('contentTrash');
});

test('a /v1 brain write after the write gate closes answers the shutdown refusal, while reads still answer', async () => {
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    brainId,
    principalResolver,
  });
  try {
    const headers = {
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
      'openknowledge-connection-type': 'cli',
    };
    const documents = `http://127.0.0.1/v1/brains/${brainId}/documents`;
    const create = (path: string) =>
      brain.fetch(
        new Request(documents, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path, content: '' }),
        }),
      );
    const created = await create('before.md');
    expect(created.status, await created.clone().text()).toBe(201);
    await brain.mutations.close();
    const refused = await create('after.md');
    expect({ status: refused.status, body: await refused.json() }).toMatchObject({
      status: 503,
      body: { code: 'SERVICE_UNAVAILABLE', message: 'The server is shutting down.' },
    });
    expect(refused.headers.get('retry-after')).toBeNull();
    const listed = await brain.fetch(
      new Request(`http://127.0.0.1/v1/brains/${brainId}/files`, { headers }),
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      items: [expect.objectContaining({ kind: 'document', path: 'before.md' })],
    });
  } finally {
    await brain.close();
  }
});

test('a gated write still pending at close bounds the drain, and the gate refuses new writes from the moment close starts', async () => {
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    brainId,
    principalResolver,
    shutdownTimeoutMs: 20,
  });
  const released = Promise.withResolvers<void>();
  const held = brain.mutations.run(() => released.promise);
  const closing = brain.close();
  try {
    await expect(brain.mutations.run(async () => undefined)).rejects.toThrow(
      'The server is shutting down.',
    );
    await expect(closing).rejects.toBeInstanceOf(ShutdownTimeoutError);
  } finally {
    released.resolve();
    await held;
    await brain.closed;
  }
});

test('asset operations on a missing asset report it as absent', async () => {
  const host = await start(await databasePath());
  const cases = [
    { route: 'rename-path', body: { kind: 'asset', fromPath: 'a.png', toPath: 'b.png' } },
    { route: 'delete-path', body: { kind: 'asset', path: 'a.png' } },
  ];
  for (const item of cases) {
    const response = await fetch(`${host.url}/api/${item.route}`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify(item.body),
    });
    expect(response.status, item.route).toBe(404);
    const body = await response.json();
    expect(ProblemTypeSchema.parse(body.type)).toBe('urn:openknowledge:error:doc-not-found');
  }
});

test('standalone listener closes unclaimed upgrades and can shut down', async () => {
  const host = await start(await databasePath());
  const socket = connect(Number(new URL(host.url).port), '127.0.0.1');
  try {
    await once(socket, 'connect');
    const closed = once(socket, 'close');
    socket.write(
      'GET /unknown HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    );
    await closed;
    expect(socket.closed).toBe(true);
    await expect(host.close()).resolves.toBeUndefined();
  } finally {
    socket.destroy();
  }
});

test('listener shutdown drains an ordinary HTTP response released after shutdown starts', async () => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    brainId,
    principalResolver: {
      name: 'gated-http',
      async resolve(evidence) {
        entered.resolve();
        await released.promise;
        return principalResolver.resolve(evidence);
      },
    },
  });
  const listener = await listenNodeBrain(brain);
  const agent = new Agent({ keepAlive: true });
  try {
    const response = new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          `${listener.url}/api/server-info`,
          {
            agent,
            headers: { authorization: 'Bearer local-secret' },
          },
          (incoming) => {
            let body = '';
            incoming.setEncoding('utf8');
            incoming.on('data', (chunk) => {
              body += chunk;
            });
            incoming.on('end', () => resolve({ status: incoming.statusCode, body }));
            incoming.on('error', reject);
          },
        );
        request.on('error', reject);
        request.end();
      },
    );
    await entered.promise;
    let closed = false;
    const closing = listener.close().then(() => {
      closed = true;
    });
    await nextTurn();
    expect(closed).toBe(false);
    released.resolve();
    const completed = await response;
    expect(completed.status).toBe(200);
    expect(JSON.parse(completed.body)).toMatchObject({
      serverInstanceId: brain.serverInstanceId,
    });
    await expect.poll(() => closed, { timeout: 1000 }).toBe(true);
    await closing;
  } finally {
    released.resolve();
    agent.destroy();
    await listener.close();
    await brain.close();
  }
});

async function gatedBrain(shutdownTimeoutMs?: number) {
  let holding = false;
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    brainId,
    ...(shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }),
    principalResolver: {
      name: 'gated-http',
      async resolve(evidence) {
        if (holding) {
          entered.resolve();
          await released.promise;
        }
        return principalResolver.resolve(evidence);
      },
    },
  });
  return {
    project: brain,
    hold() {
      holding = true;
      return entered.promise;
    },
    release: () => released.resolve(),
  };
}

const shutdownRefusal = {
  status: 503,
  body: { code: 'SERVICE_UNAVAILABLE', message: 'The server is shutting down.' },
  retryAfter: '2',
};

async function refusalOf(response: Response) {
  return {
    status: response.status,
    body: await response.json(),
    retryAfter: response.headers.get('retry-after'),
  };
}

function filesRead(): RequestInit {
  return { headers: { authorization: 'Bearer local-secret' } };
}

test.each([
  { read: 'a GET read', method: 'GET', path: 'files', body: undefined },
  { read: 'a QUERY read', method: 'QUERY', path: 'links/dead', body: '{}' },
])(
  'listener shutdown ends $read in flight with the shutdown refusal',
  async ({ method, path, body }) => {
    const gated = await gatedBrain();
    const listener = await listenNodeBrain(gated.project);
    try {
      const entered = gated.hold();
      const answer = fetch(`${listener.url}/v1/brains/${brainId}/${path}`, {
        method,
        headers: {
          'openknowledge-connection-type': 'cli',
          authorization: 'Bearer local-secret',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
      });
      await entered;
      const closing = listener.close();
      expect(await refusalOf(await answer)).toMatchObject(shutdownRefusal);
      gated.release();
      await closing;
    } finally {
      gated.release();
      await listener.close();
      await gated.project.close();
    }
  },
);

test('a read the listener ended holds brain teardown, up to the brain shutdown bound', async () => {
  const gated = await gatedBrain(200);
  const listener = await listenNodeBrain(gated.project);
  try {
    const entered = gated.hold();
    const answer = fetch(`${listener.url}/v1/brains/${brainId}/files`, asCli(filesRead()));
    await entered;
    const listenerClosing = listener.close();
    expect(await refusalOf(await answer)).toMatchObject(shutdownRefusal);
    await listenerClosing;
    let closed = false;
    void gated.project.closed.then(() => {
      closed = true;
    });
    const closing = gated.project.close().catch((error: unknown) => error);
    expect(String(await closing)).toContain('Request drain did not finish within 200ms');
    expect(closed).toBe(false);
  } finally {
    gated.release();
    await gated.project.close().catch(() => undefined);
    await gated.project.closed;
  }
});

test('listener shutdown lets a /v1 write in flight finish', async () => {
  const gated = await gatedBrain();
  const listener = await listenNodeBrain(gated.project);
  try {
    const entered = gated.hold();
    const answer = fetch(`${listener.url}/v1/brains/${brainId}/documents`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: 'held.md', content: '' }),
    });
    await entered;
    const closing = listener.close();
    await nextTurn();
    gated.release();
    const created = await answer;
    expect(created.status, await created.clone().text()).toBe(201);
    await closing;
  } finally {
    gated.release();
    await listener.close();
    await gated.project.close();
  }
});

test('brain shutdown ends a /v1 read in flight with the shutdown refusal', async () => {
  const gated = await gatedBrain();
  try {
    const entered = gated.hold();
    const answer = gated.project.fetch(
      new Request(`http://127.0.0.1/v1/brains/${brainId}/files`, asCli(filesRead())),
    );
    await entered;
    const closing = gated.project.close();
    expect(await refusalOf(await answer)).toMatchObject(shutdownRefusal);
    gated.release();
    await closing;
  } finally {
    gated.release();
    await gated.project.close();
  }
});

test('brain shutdown waits, up to its bound, for the work of a read it ended', async () => {
  const gated = await gatedBrain(200);
  try {
    const entered = gated.hold();
    const answer = gated.project.fetch(
      new Request(`http://127.0.0.1/v1/brains/${brainId}/files`, asCli(filesRead())),
    );
    await entered;
    let closed = false;
    void gated.project.closed.then(() => {
      closed = true;
    });
    const closing = gated.project.close().catch((error: unknown) => error);
    expect(await refusalOf(await answer)).toMatchObject(shutdownRefusal);
    expect(String(await closing)).toContain('Request drain did not finish within 200ms');
    expect(closed).toBe(false);
  } finally {
    gated.release();
    await gated.project.closed;
  }
});

test('a drain timeout retains storage ownership until the admitted write finishes', async () => {
  const path = await databasePath();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: path,
    brainId,
    shutdownTimeoutMs: 20,
    principalResolver: {
      name: 'blocked-write',
      async resolve(evidence) {
        entered.resolve();
        await released.promise;
        return principalResolver.resolve(evidence);
      },
    },
  });
  const write = brain.fetch(
    new Request('http://localhost/api/create-page', {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: 'retained.md', title: 'Retained' }),
    }),
  );
  await entered.promise;
  try {
    await expect(brain.close()).rejects.toBeInstanceOf(ShutdownTimeoutError);
    await expect(
      startNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath: path,
        brainId,
        principalResolver,
      }),
    ).rejects.toThrow('held by another live holder');
    expect(
      (
        await brain.fetch(
          new Request('http://localhost/api/server-info', {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        )
      ).status,
    ).toBe(503);
  } finally {
    released.resolve();
    expect((await write).status).toBe(200);
    await brain.closed;
  }
  const reopened = await start(path);
  const response = await fetch(`${reopened.url}/v1/brains/local/files`, {
    headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer local-secret' },
  });
  expect(await response.json()).toMatchObject({
    items: [{ kind: 'document', path: 'retained.md' }],
  });
});

test('a runtime shutdown timeout does not close storage under the pending runtime', async () => {
  const path = await databasePath();
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: path,
    brainId,
    principalResolver,
    shutdownTimeoutMs: 20,
  });
  const released = Promise.withResolvers<void>();
  const destroy = brain.runtime.destroy.bind(brain.runtime);
  const spy = vi.spyOn(brain.runtime, 'destroy').mockImplementation(async () => {
    await released.promise;
    await destroy();
  });
  try {
    await expect(brain.close()).rejects.toBeInstanceOf(ShutdownTimeoutError);
    await expect(
      startNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath: path,
        brainId,
        principalResolver,
      }),
    ).rejects.toThrow('held by another live holder');
  } finally {
    released.resolve();
    await brain.closed;
    spy.mockRestore();
  }
  await start(path);
});

test('HTTP shutdown forcibly closes a stalled response and reports the deadline', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const socket = connect(address.port, '127.0.0.1');
  await once(socket, 'connect');
  const requested = once(server, 'request');
  const disconnected = once(socket, 'close');
  socket.write('GET /stalled HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await requested;
  try {
    await expect(closeHttpServer(server, 20)).rejects.toBeInstanceOf(ShutdownTimeoutError);
    await disconnected;
  } finally {
    socket.destroy();
    server.closeAllConnections();
  }
});

test('a collaboration shutdown that times out reports the timeout and leaves no open socket', async () => {
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: await databasePath(),
    brainId,
    principalResolver,
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain, { timeoutMs: 300, keepaliveGraceMs: 10 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const stuck = vi
    .spyOn(brain.runtime.application.sessionManager, 'closeAllForAgent')
    .mockReturnValue(new Promise(() => {}));
  const keepalive = (connectionId: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const query = new URLSearchParams({ connectionId, clientName: 'claude-code' });
      const socket = new WebSocket(
        `ws://127.0.0.1:${address.port}/collab/keepalive?${query.toString()}`,
        { headers: { authorization: 'Bearer local-secret' } },
      );
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
    });
  try {
    const leaving = await keepalive('stuck-agent');
    const edited = await writeDocumentAt(
      `http://127.0.0.1:${address.port}/v1/brains/${brainId}`,
      'stuck.md',
      { content: '# Stuck\n', mode: 'replace' },
      {
        headers: {
          authorization: 'Bearer local-secret',
          [SESSION_ID_HEADER]: 'stuck-agent',
        },
        send: (url, init) => brain.fetch(new Request(url, asCli(init))),
      },
    );
    expect(edited.status, await edited.clone().text()).toBe(200);
    const minted = toBroadcasterKey(((await edited.json()) as { sessionId: string }).sessionId);
    leaving.close();
    await vi.waitFor(() => expect(stuck).toHaveBeenCalledWith(minted, expect.any(Function)));
    expect(stuck.mock.calls[0]?.[1]?.()).toBe(true);
    const bystander = await keepalive('bystander-agent');
    await expect(attachment.close()).rejects.toBeInstanceOf(ShutdownTimeoutError);
    expect(stuck.mock.calls[0]?.[1]?.()).toBe(false);
    await vi.waitFor(() => expect(bystander.readyState).toBe(WebSocket.CLOSED), { timeout: 2_000 });
  } finally {
    server.close();
    stuck.mockRestore();
    await brain.close();
  }
});

async function composedOverSqlite(
  teardown: {
    onDrained?: () => Promise<void>;
    onClosed: () => void | Promise<void>;
  },
  composition: {
    shutdownTimeoutMs?: number;
    headMirrorHold?: () => Promise<void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'project-lifecycle-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'), {
    nativeBinding: nativeBindingFor({}),
  });
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    ...(composition.headMirrorHold === undefined
      ? {}
      : { headMirrorHold: composition.headMirrorHold, headMirrorTrailingMs: 0 }),
  });
  const brain = await composeNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    db,
    storage,
    brainId,
    serverInstanceId: randomUUID(),
    principalResolver,
    shutdownTimeoutMs: composition.shutdownTimeoutMs ?? 100,
    ...(teardown.onDrained === undefined ? {} : { onDrained: teardown.onDrained }),
    onClosed: teardown.onClosed,
  });
  onTestFinished(brain.runtime.destroy.bind(brain.runtime));
  return { db, project: brain };
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

test('a projection stuck in the head mirror cannot hold the lease past the brain shutdown bound', async () => {
  const held = vi.fn(() => new Promise<void>(() => {}));
  const { db, project: brain } = await composedOverSqlite(
    { onClosed: () => {} },
    { shutdownTimeoutMs: 1_000, headMirrorHold: held },
  );
  const call = (route: string, body: unknown) =>
    brain.fetch(
      new Request(`http://127.0.0.1/v1/brains/local/${route}`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          authorization: 'Bearer local-secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  const created = await call('documents', { path: 'stuck-projection.md', content: '' });
  expect(created.status, await created.clone().text()).toBe(201);
  const { document } = (await created.json()) as { document: { id: string } };
  const written = await call(`documents/${encodeURIComponent(document.id)}/content/write`, {
    content: 'a body whose head projection never finishes',
    mode: 'replace',
  });
  expect(written.ok, await written.text()).toBe(true);
  await vi.waitFor(() => expect(held).toHaveBeenCalled());

  const failure = await brain.close().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(failure).toBeUndefined();
  const lease = await db.query<{ expires_at: number }>(
    'SELECT expires_at FROM leases WHERE lease_key = ?',
    [brainId],
  );
  expect(lease.rows[0]?.expires_at).toBeLessThanOrEqual(db.now());
});

test('close reports every teardown failure and still runs the later steps', async () => {
  const closed: string[] = [];
  const { project: brain } = await composedOverSqlite({
    onDrained: async () => {
      closed.push('drained');
      throw new Error('The local teardown failed');
    },
    onClosed: async () => {
      closed.push('closed');
      throw new Error('The close callback failed');
    },
  });
  const destroy = vi
    .spyOn(brain.runtime, 'destroy')
    .mockRejectedValue(new Error('The runtime destroy failed'));
  try {
    const failure = await brain.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('close did not aggregate');
    expect(failure.errors.map((error) => (error as Error).message)).toEqual([
      'The local teardown failed',
      'The runtime destroy failed',
      'The close callback failed',
    ]);
    expect(closed).toEqual(['drained', 'closed']);
    await brain.closed;
  } finally {
    destroy.mockRestore();
  }
});

test('a slow teardown phase does not consume the shutdown window destroy gets', async () => {
  const shutdownTimeoutMs = 100;
  const phaseDurationMs = (shutdownTimeoutMs * 3) / 4;
  const closed: string[] = [];
  const { project: brain } = await composedOverSqlite(
    {
      onDrained: async () => {
        closed.push('drained');
        await sleep(phaseDurationMs);
      },
      onClosed: () => {
        closed.push('closed');
      },
    },
    { shutdownTimeoutMs },
  );
  await brain.settleLinks();

  const spy = vi.spyOn(brain.runtime, 'destroy').mockImplementation(async () => {
    await sleep(phaseDurationMs);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    spy.mockRestore();
  });

  const closing = brain.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(2 * phaseDurationMs);
  const failure = await closing;
  expect(failure).toBeUndefined();
  expect(spy).toHaveBeenCalled();
  expect(closed).toEqual(['drained', 'closed']);
  await brain.closed;
});

test('a step failure collected before a later bound fires still reaches the log', async () => {
  const closed: string[] = [];
  const { project: brain } = await composedOverSqlite({
    onDrained: async () => {
      closed.push('drained');
      throw new Error('The local teardown failed');
    },
    onClosed: () => {
      closed.push('closed');
    },
  });
  const warns: { data: unknown; message: string }[] = [];
  const warn = vi
    .spyOn(getLogger('node-brain'), 'warn')
    .mockImplementation((data, message) => void warns.push({ data, message }));
  onTestFinished(() => warn.mockRestore());
  const spy = vi.spyOn(brain.runtime, 'destroy').mockImplementation(async () => {
    await sleep(150);
  });
  try {
    const failure = await brain.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ShutdownTimeoutError);
    await brain.closed;
    expect(closed).toEqual(['drained', 'closed']);
    expect(warns.map(({ data }) => data)).toContainEqual(
      expect.objectContaining({
        step: 'Local teardown',
        err: expect.objectContaining({ message: 'The local teardown failed' }),
      }),
    );
  } finally {
    spy.mockRestore();
  }
});
