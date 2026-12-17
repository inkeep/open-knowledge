import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { CloudAuthError } from '../../cloud-auth/errors.ts';
import { DESKTOP_PRODUCTS } from '../../constants/product.ts';
import {
  answerGatewayOwnerProof,
  type BackgroundHostPaths,
  backgroundHostPaths,
  CONTROL_MAX_FRAME_BYTES,
  CONTROL_PROTOCOL_VERSION,
  ControlError,
  type ControlProgress,
  type ControlServer,
  confirmGatewayOwner,
  connectControlSocket,
  ensureGatewayToken,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  GatewayConflictError,
  inspectGatewayOwner,
  inspectLiveGateway,
  QUIT_WINDOWS_ASK,
  serveControlSocket,
  watchControlLiveness,
} from '../index.ts';

let home: string;
let paths: BackgroundHostPaths;
let server: ControlServer | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-ctl-'));
  chmodSync(home, 0o700);
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

const hello = () => ({ pid: process.pid, port: 24819, version: '1.2.3', host: 'app' as const });

async function start(handlers: Parameters<typeof serveControlSocket>[1]['handlers'] = {}) {
  server = await serveControlSocket(paths, { hello, handlers });
  return server;
}

function raw(): Promise<{ socket: Socket; send(value: unknown): void; next(): Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const socket = connect(paths.controlSocketPath);
    const lines: unknown[] = [];
    const waiters: ((value: unknown) => void)[] = [];
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const value = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        const waiter = waiters.shift();
        if (waiter) waiter(value);
        else lines.push(value);
        index = buffer.indexOf('\n');
      }
    });
    socket.once('error', reject);
    socket.once('connect', () =>
      resolve({
        socket,
        send: (value) => socket.write(`${JSON.stringify(value)}\n`),
        next: () =>
          lines.length > 0
            ? Promise.resolve(lines.shift())
            : new Promise((done) => waiters.push(done)),
      }),
    );
  });
}

async function serveAtControlSocket(onConnection: (socket: Socket) => void): Promise<void> {
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => listener.close(resolve));
  });
  const socketDir = dirname(paths.controlSocketPath);
  if (!socketDir.startsWith(home))
    onTestFinished(() => rmSync(socketDir, { recursive: true, force: true }));
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(paths.controlSocketPath, () => {
      listener.off('error', reject);
      resolve();
    });
  });
  chmodSync(paths.controlSocketPath, 0o600);
}

describe.runIf(process.platform !== 'win32')('control socket', () => {
  test('the socket is private to this user', async () => {
    await start();
    expect(statSync(paths.controlSocketPath).mode & 0o777).toBe(0o600);
  });

  test('hello answers with the host identity and protocol version', async () => {
    await start();
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1.2.3',
    });
    expect(client.hello).toEqual({
      protocol: CONTROL_PROTOCOL_VERSION,
      ...hello(),
    });
    client.close();
  });

  test('a request before hello, an unsupported protocol and an unknown kind are refused without closing the connection', async () => {
    await start({ status: () => ({ projects: 0 }) });
    const peer = await raw();
    peer.send({ id: 1, kind: 'status', params: {} });
    expect(await peer.next()).toMatchObject({
      id: 1,
      ok: false,
      error: { code: 'bad-request', message: 'Send hello first.' },
    });
    peer.send({ id: 2, kind: 'hello', params: { protocol: 99, client: 'app', version: 'x' } });
    expect(await peer.next()).toMatchObject({ id: 2, ok: false, error: { code: 'unsupported' } });
    peer.send({
      id: 6,
      kind: 'hello',
      params: { protocol: CONTROL_PROTOCOL_VERSION, version: 'x' },
    });
    expect(await peer.next()).toMatchObject({ id: 6, ok: false, error: { code: 'unsupported' } });
    peer.send({
      id: 7,
      kind: 'hello',
      params: { protocol: CONTROL_PROTOCOL_VERSION, client: 'toaster', version: 'x' },
    });
    expect(await peer.next()).toMatchObject({ id: 7, ok: false, error: { code: 'unsupported' } });
    peer.send({
      id: 3,
      kind: 'hello',
      params: { protocol: CONTROL_PROTOCOL_VERSION, client: 'app', version: 'x' },
    });
    expect(await peer.next()).toMatchObject({ id: 3, ok: true });
    peer.send({ id: 4, kind: 'teleport', params: {} });
    expect(await peer.next()).toMatchObject({ id: 4, ok: false, error: { code: 'unsupported' } });
    peer.send({ id: 8, kind: 'toString', params: {} });
    expect(await peer.next()).toMatchObject({ id: 8, ok: false, error: { code: 'unsupported' } });
    peer.send({ id: 5, kind: 'status', params: {} });
    expect(await peer.next()).toEqual({ id: 5, ok: true, result: { projects: 0 } });
    peer.socket.destroy();
  });

  test.each([0, 1, CONTROL_PROTOCOL_VERSION - 1, CONTROL_PROTOCOL_VERSION + 1, 1.5, '1', null])(
    'a hello outside the accepted protocol range (%s) is refused with the range as data and as text, and no remedy aimed at the client',
    async (protocol) => {
      await start();
      const peer = await raw();
      peer.send({ id: 1, kind: 'hello', params: { protocol, client: 'tray', version: 'x' } });
      const reply = (await peer.next()) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(reply).toMatchObject({
        id: 1,
        ok: false,
        error: {
          code: 'unsupported',
          accepts: { min: CONTROL_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION },
        },
      });
      expect(reply.error.message).toBe(
        `Protocol ${String(protocol)} is not supported; this host accepts ${CONTROL_PROTOCOL_VERSION} through ${CONTROL_PROTOCOL_VERSION}.`,
      );
      peer.socket.destroy();
    },
  );

  test('a version 1 peer cannot call the typed account-token relay', async () => {
    const relay = vi.fn(() => ({ kind: 'signed-out' }));
    await start({ 'front-door': relay });
    const peer = await raw();
    peer.send({ id: 1, kind: 'hello', params: { protocol: 1, client: 'app', version: 'old' } });
    expect(await peer.next()).toMatchObject({
      id: 1,
      ok: false,
      error: {
        code: 'unsupported',
        accepts: { min: CONTROL_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION },
      },
    });
    peer.send({ id: 2, kind: 'front-door', params: { method: 'apiToken', args: [] } });
    expect(await peer.next()).toMatchObject({
      id: 2,
      ok: false,
      error: { code: 'bad-request', message: 'Send hello first.' },
    });
    expect(relay).not.toHaveBeenCalled();
    peer.socket.destroy();
  });

  test('handler results and typed errors reach the client', async () => {
    await start({
      bind: (params) => ({ bound: params.projectUrl }),
      unbind: () => {
        throw new ControlError('not-found', 'No such binding.');
      },
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    expect(await client.request('bind', { projectUrl: 'https://x/p/1' })).toEqual({
      bound: 'https://x/p/1',
    });
    await expect(client.request('unbind', { projectUrl: 'https://x/p/2' })).rejects.toMatchObject({
      code: 'not-found',
      message: 'No such binding.',
    });
    client.close();
  });

  test("a typed error's reason reaches the client with it", async () => {
    await start({
      'front-door': () => {
        throw new ControlError(
          'failed',
          'This account was deleted.',
          undefined,
          'account-deactivated',
        );
      },
      unbind: () => {
        throw new ControlError('not-found', 'No such binding.');
      },
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    await expect(client.request('front-door', {})).rejects.toMatchObject({
      code: 'failed',
      message: 'This account was deleted.',
      reason: 'account-deactivated',
    });
    await expect(client.request('unbind', {})).rejects.toMatchObject({
      code: 'not-found',
      reason: undefined,
    });
    client.close();
  });

  test('a cloud sign-in refusal a handler throws reaches the client with its code, and an errno failure carries no reason', async () => {
    await start({
      'front-door': () => {
        throw new CloudAuthError('account-deactivated', 'This account was deleted.');
      },
      unbind: () => {
        throw Object.assign(new Error('No such file.'), { code: 'ENOENT' });
      },
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    await expect(client.request('front-door', {})).rejects.toMatchObject({
      code: 'failed',
      message: 'This account was deleted.',
      reason: 'account-deactivated',
    });
    const errno = await client.request('unbind', {}).then(
      () => null,
      (error: unknown) => error,
    );
    expect(errno).toBeInstanceOf(ControlError);
    expect(errno).toMatchObject({ code: 'failed', message: 'No such file.' });
    expect((errno as ControlError).reason).toBeUndefined();
    client.close();
  });

  test('a request with a time limit fails once the limit passes without a reply', async () => {
    await start({ stop: () => new Promise(() => undefined) });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    await expect(client.request('stop', {}, { timeoutMs: 50 })).rejects.toMatchObject({
      code: 'failed',
      message: 'No reply to stop within 0.05 seconds.',
      delivery: 'possibly-applied',
    });
    client.close();
  });

  test('a timed out liveness request closes the connection before another probe', async () => {
    const outcome = Promise.withResolvers<string>();
    let probes = 0;
    await start({
      processes: () => {
        if (++probes > 1) outcome.resolve('repeated');
        return new Promise(() => {});
      },
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    onTestFinished(() => client.close());
    client.onClose(() => outcome.resolve('closed'));
    const unanswered = vi.fn();
    watchControlLiveness(client, unanswered, { probeMs: 10, timeoutMs: 50 });
    expect(await outcome.promise).toBe('closed');
    expect(unanswered).toHaveBeenCalledExactlyOnceWith(
      'No reply to processes within 0.05 seconds.',
    );
    expect(probes).toBe(1);
  });

  test('events reach only connections subscribed to their topic', async () => {
    const host = await start();
    const folders = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const menu = await connectControlSocket(paths.controlSocketPath, {
      client: 'tray',
      version: '1',
    });
    const seenByFolders: unknown[] = [];
    const seenByMenu: unknown[] = [];
    await folders.subscribe(['folders'], (topic, event) => seenByFolders.push({ topic, event }));
    await menu.subscribe(['menu'], (topic, event) => seenByMenu.push({ topic, event }));
    host.publish('folders', { projectUrl: 'p', state: { phase: 'syncing' } });
    host.publish('menu', { rows: [] });
    await expect.poll(() => seenByFolders.length).toBe(1);
    await expect.poll(() => seenByMenu.length).toBe(1);
    expect(seenByFolders[0]).toEqual({
      topic: 'folders',
      event: { projectUrl: 'p', state: { phase: 'syncing' } },
    });
    expect(seenByMenu[0]).toEqual({ topic: 'menu', event: { rows: [] } });
    folders.close();
    menu.close();
  });

  test('a subscribe that adds a topic tells the host which connection now holds it, the reply names the topics held, and publish answers how many subscribers it was written to', async () => {
    const changed: { readonly id: number; readonly topics: readonly string[] }[] = [];
    server = await serveControlSocket(paths, {
      hello,
      handlers: {},
      onTopicsChanged: (connection) =>
        changed.push({ id: connection.id, topics: [...connection.topics] }),
    });
    const subscriber = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const other = await connectControlSocket(paths.controlSocketPath, {
      client: 'tray',
      version: '1',
    });
    const seen: unknown[] = [];

    await subscriber.subscribe(['notifications'], (topic, event) => seen.push({ topic, event }));
    const again = await subscriber.request('subscribe', { topics: ['notifications'] });
    const menuOnly = await other.request('subscribe', { topics: ['menu', 'no-such-topic'] });
    const reached = server.publish('notifications', { unread: 2 });
    const reachedNone = server.publish('folders', { kind: 'nobody' });

    await expect.poll(() => seen).toHaveLength(1);
    expect(seen).toEqual([{ topic: 'notifications', event: { unread: 2 } }]);
    expect(again).toEqual({ topics: ['notifications'] });
    expect(menuOnly).toEqual({ topics: ['menu'] });
    expect(changed).toEqual([
      { id: 1, topics: ['notifications'] },
      { id: 2, topics: ['menu'] },
    ]);
    expect(reached).toBe(1);
    expect(reachedNone).toBe(0);
    subscriber.close();
    other.close();
  });

  test('a relayed daemon event reaches its subscriber whole, and so does an event whose fields share every frame field name', async () => {
    const host = await start();
    const app = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const seen: unknown[] = [];
    await app.subscribe(['folders'], (topic, event) => seen.push({ topic, event }));
    const relayedDaemonEvent = {
      kind: 'daemon',
      projectUrl: 'https://cloud.example/projects/p1',
      event: {
        kind: 'upload-created',
        relPath: 'media/pic.png',
        reservedPath: 'media/pic.png',
        uploadId: 'upload-1',
        deduped: false,
      },
      root: 'folder',
    };
    const namedLikeFrameFields = {
      topic: 'menu',
      event: 'gateway',
      id: 7,
      kind: 'status',
      ok: false,
      result: 'r',
      error: { code: 'failed', message: 'm' },
      ask: 'h1',
      params: { p: 1 },
      replyTo: 'h2',
      progressOf: 7,
      progress: { phase: 'importing' },
    };

    host.publish('folders', relayedDaemonEvent);
    host.publish('folders', namedLikeFrameFields);

    await expect.poll(() => seen).toHaveLength(2);
    expect(seen).toEqual([
      { topic: 'folders', event: relayedDaemonEvent },
      { topic: 'folders', event: namedLikeFrameFields },
    ]);
    app.close();
  });

  test("progress a handler sends reaches only its own request's callback, leaves that request waiting until its reply, and is dropped once the reply is in", async () => {
    const replies = new Map<string, PromiseWithResolvers<unknown>>();
    const senders = new Map<string, ControlProgress>();
    await start({
      work: (params, _connection, progress) => {
        const name = String(params.name);
        senders.set(name, progress);
        progress({ name, step: 1 });
        const reply = Promise.withResolvers<unknown>();
        replies.set(name, reply);
        return reply.promise;
      },
      echo: (params) => params,
    });
    const app = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const heard = { a: [] as unknown[], b: [] as unknown[] };
    let aSettled = false;
    const a = app
      .request('work', { name: 'a' }, { onProgress: (progress) => heard.a.push(progress) })
      .finally(() => {
        aSettled = true;
      });
    const b = app.request(
      'work',
      { name: 'b' },
      { onProgress: (progress) => heard.b.push(progress) },
    );
    const unheard = app.request('work', { name: 'c' });
    await expect
      .poll(() => heard)
      .toEqual({ a: [{ name: 'a', step: 1 }], b: [{ name: 'b', step: 1 }] });
    expect(aSettled).toBe(false);
    senders.get('a')?.({ name: 'a', step: 2 });
    senders.get('c')?.({ name: 'c', step: 2 });
    replies.get('a')?.resolve({ done: 'a' });
    expect(await a).toEqual({ done: 'a' });
    expect(heard.a).toEqual([
      { name: 'a', step: 1 },
      { name: 'a', step: 2 },
    ]);
    senders.get('a')?.({ name: 'a', step: 3 });
    senders.get('b')?.({ name: 'b', step: 2 });
    expect(await app.request('echo', { after: 'a' })).toEqual({ after: 'a' });
    expect(heard).toEqual({
      a: [
        { name: 'a', step: 1 },
        { name: 'a', step: 2 },
      ],
      b: [
        { name: 'b', step: 1 },
        { name: 'b', step: 2 },
      ],
    });
    replies.get('b')?.resolve({ done: 'b' });
    replies.get('c')?.resolve({ done: 'c' });
    expect(await b).toEqual({ done: 'b' });
    expect(await unheard).toEqual({ done: 'c' });
    app.close();
  });

  test('a request reaches its handler with every param, including params named like frame fields', async () => {
    await start({ echo: (params) => params });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    const params = {
      id: 'param-id',
      kind: 'param-kind',
      params: 'nested',
      topic: 'menu',
      replyTo: 'h1',
    };
    expect(await client.request('echo', params)).toEqual(params);
    client.close();
  });

  test('a host-to-app request is answered by the connection that issued the bind', async () => {
    await start({
      bind: async (_params, connection) => ({
        folder: await connection.ask('prompt-folder', { suggested: '/Users/me/Notes' }),
      }),
    });
    const app = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    app.answer((kind, params) => (kind === 'prompt-folder' ? `${params.suggested}-picked` : null));
    expect(await app.request('bind', { projectUrl: 'p' })).toEqual({
      folder: '/Users/me/Notes-picked',
    });
    app.close();
  });

  test('a host-to-app request with no app to answer resolves as cancelled', async () => {
    const asked: Promise<unknown>[] = [];
    const host = await start({
      bind: (_params, connection) => {
        asked.push(connection.ask('confirm-seed', {}));
        return 'asked';
      },
    });
    const cli = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    await cli.request('bind', { projectUrl: 'p' });
    cli.close();
    await expect(asked[0]).resolves.toBeNull();
    expect(host.connections()).toHaveLength(0);
  });

  test('a question that reaches the app before it installs its handler is answered by that handler', async () => {
    const reply = Promise.withResolvers<unknown>();
    await serveAtControlSocket((socket) => {
      let buffer = '';
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const frame = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
          buffer = buffer.slice(end + 1);
          if (frame.kind === 'hello')
            socket.write(
              `${JSON.stringify({ id: frame.id, ok: true, result: { protocol: CONTROL_PROTOCOL_VERSION, ...hello() } })}\n${JSON.stringify({ ask: 'h1', kind: QUIT_WINDOWS_ASK, params: {} })}\n`,
            );
          else if (typeof frame.id === 'number')
            socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: null })}\n`);
          if (frame.replyTo === 'h1') reply.resolve(frame.result);
        }
      });
    });
    const app = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    await app.request('processes', {});
    app.answer((kind) => (kind === QUIT_WINDOWS_ASK ? { answer: 'agreed' } : null));
    expect(await reply.promise).toEqual({ answer: 'agreed' });
    app.close();
  });

  test('a call whose reply cannot be written lets go of its admission as lost, not answered', async () => {
    const outcomes: string[] = [];
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    server = await serveControlSocket(paths, {
      hello,
      handlers: {
        slow: async () => {
          entered.resolve();
          await finish.promise;
          return { done: true };
        },
      },
      admit: () => (outcome) => {
        outcomes.push(outcome);
      },
    });
    const served: Socket[] = [];
    server.server.on('connection', (socket: Socket) => served.push(socket));
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    onTestFinished(() => client.close());
    const asked = client.request('slow').catch(() => undefined);
    await entered.promise;
    served[0]?.end();
    finish.resolve();
    await asked;
    await expect.poll(() => outcomes, { timeout: 2000, interval: 10 }).toHaveLength(1);
    expect(outcomes).toEqual(['lost']);
  });

  test('a reply over the frame limit reaches the client as a refusal and is logged with the request it answered', async () => {
    const logged: string[] = [];
    server = await serveControlSocket(paths, {
      hello,
      handlers: { 'menu-bar': () => ({ rows: 'x'.repeat(CONTROL_MAX_FRAME_BYTES) }) },
      log: (message) => logged.push(message),
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    await expect(client.request('menu-bar')).rejects.toMatchObject({
      code: 'failed',
      message: 'Reply too large.',
    });
    expect(logged).toEqual([
      expect.stringMatching(
        new RegExp(
          `^control reply to menu-bar is \\d+ bytes, over the ${CONTROL_MAX_FRAME_BYTES}-byte limit`,
        ),
      ),
    ]);
    client.close();
  });

  test('oversize replies are logged once per request kind until one fits, each kind on its own, and replies that never crossed the limit log nothing', async () => {
    const logged: string[] = [];
    const size = { 'menu-bar': 0, 'menu-view': 0 };
    const reply = (kind: keyof typeof size) => () => ({ rows: 'x'.repeat(size[kind]) });
    server = await serveControlSocket(paths, {
      hello,
      handlers: {
        'menu-bar': reply('menu-bar'),
        'menu-view': reply('menu-view'),
        status: () => 'ok',
      },
      log: (message) => logged.push(message),
    });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    const ask = (kind: string) =>
      client.request(kind).then(
        () => 'sent',
        () => 'refused',
      );
    const big = CONTROL_MAX_FRAME_BYTES;
    const steps: [keyof typeof size, number][] = [
      ['menu-bar', 10],
      ['menu-bar', big],
      ['menu-bar', big],
      ['menu-view', big],
      ['menu-bar', 10],
      ['menu-bar', 10],
      ['menu-view', big],
      ['menu-view', 10],
    ];
    const outcomes: string[] = [];
    for (const [kind, bytes] of steps) {
      size[kind] = bytes;
      outcomes.push(await ask(kind));
    }
    expect(await ask('status')).toBe('sent');
    expect(outcomes).toEqual([
      'sent',
      'refused',
      'refused',
      'refused',
      'sent',
      'sent',
      'refused',
      'sent',
    ]);
    expect(logged.map((line) => line.replace(/\d+ bytes/, 'N bytes'))).toEqual([
      expect.stringMatching(/^control reply to menu-bar is N bytes, over the/),
      expect.stringMatching(/^control reply to menu-view is N bytes, over the/),
      'control reply to menu-bar fits again at N bytes',
      'control reply to menu-view fits again at N bytes',
    ]);
    client.close();
  });

  test('an oversized frame closes only that connection', async () => {
    await start({ status: () => 'ok' });
    const peer = await raw();
    const closed = new Promise((resolve) => peer.socket.once('close', resolve));
    peer.socket.write('x'.repeat(CONTROL_MAX_FRAME_BYTES + 1));
    await closed;
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'cli',
      version: '1',
    });
    expect(await client.request('status')).toBe('ok');
    client.close();
  });
});

describe.runIf(process.platform !== 'win32')('brain names on the control socket', () => {
  const BRAIN_ID = '0f8b5a52-9c1e-4d2a-8f00-5b2a3c4d5e6f';
  const URL_OF_BRAIN = 'https://cloud.example/brains/b1';
  const currentHello = { protocol: CONTROL_PROTOCOL_VERSION, client: 'app', version: '1' };

  async function greeted(params: Record<string, unknown>) {
    const wire = await raw();
    wire.send({ id: 1, kind: 'hello', params });
    expect(await wire.next()).toMatchObject({ id: 1, ok: true });
    return wire;
  }

  function startHandlers(seen: unknown[]) {
    return {
      'start-project-server': (
        params: Record<string, unknown>,
        _c: unknown,
        progress: ControlProgress,
      ) => {
        seen.push(params);
        progress({ projectId: BRAIN_ID, phase: 'scanning', done: 0, total: 1 });
        return { kind: 'ready', storage: 'folder', folder: '/notes', projectId: BRAIN_ID };
      },
      'locate-project': (params: Record<string, unknown>) => {
        seen.push(params);
        return { kind: 'not-found' };
      },
      processes: () => [{ pid: 7, kind: 'project-server', project: 'notes', startedAt: 'now' }],
      'menu-view': () => ({
        openProjects: [BRAIN_ID],
        agents: [{ name: 'Plan', projectName: 'Notes' }],
      }),
    };
  }

  async function fakeHost(greeting: Record<string, unknown>, reply: unknown) {
    const frames: { kind: string; params: Record<string, unknown> }[] = [];
    await serveAtControlSocket((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const message = JSON.parse(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
          frames.push({ kind: message.kind, params: message.params });
          const result =
            message.kind === 'hello'
              ? { protocol: CONTROL_PROTOCOL_VERSION, ...hello(), ...greeting }
              : reply;
          socket.write(`${JSON.stringify({ id: message.id, ok: true, result })}\n`);
        }
      });
    });
    return frames;
  }

  test('the client can use a newer protocol host that accepted its hello', async () => {
    const protocol = CONTROL_PROTOCOL_VERSION + 1;
    const frames = await fakeHost({ protocol }, { projects: 0 });
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    onTestFinished(() => client.close());
    expect(frames[0]).toEqual({ kind: 'hello', params: currentHello });
    expect(client.hello).toEqual({ ...hello(), protocol });
    expect(await client.request('status')).toEqual({ projects: 0 });
  });

  test.each([CONTROL_PROTOCOL_VERSION - 1, CONTROL_PROTOCOL_VERSION + 0.5, '5'])(
    'the client rejects an older or malformed protocol in a successful hello (%s)',
    async (protocol) => {
      await fakeHost({ protocol }, null);
      await expect(
        connectControlSocket(paths.controlSocketPath, { client: 'app', version: '1' }),
      ).rejects.toThrow('Malformed hello.');
    },
  );

  test('the client sends brain names and reads brain-named replies back under its own names', async () => {
    const frames = await fakeHost(
      {},
      { kind: 'ready', storage: 'folder', folder: '/notes', brainId: BRAIN_ID },
    );
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const reply = await client.request('start-project-server', {
      mode: 'start-or-reuse',
      target: { kind: 'id', projectId: BRAIN_ID },
    });
    expect(frames).toEqual([
      {
        kind: 'hello',
        params: { protocol: CONTROL_PROTOCOL_VERSION, client: 'app', version: '1' },
      },
      {
        kind: 'start-brain-server',
        params: { mode: 'start-or-reuse', target: { kind: 'id', brainId: BRAIN_ID } },
      },
    ]);
    expect(reply).toEqual({
      kind: 'ready',
      storage: 'folder',
      folder: '/notes',
      projectId: BRAIN_ID,
    });
    client.close();
  });

  test('a host answers in brain names and hands its handlers their own names', async () => {
    const seen: unknown[] = [];
    await start(startHandlers(seen));
    const wire = await greeted(currentHello);
    wire.send({
      id: 2,
      kind: 'start-brain-server',
      params: { mode: 'start-or-reuse', target: { kind: 'id', brainId: BRAIN_ID } },
    });
    expect(await wire.next()).toEqual({
      progressOf: 2,
      progress: { brainId: BRAIN_ID, phase: 'scanning', done: 0, total: 1 },
    });
    expect(await wire.next()).toEqual({
      id: 2,
      ok: true,
      result: { kind: 'ready', storage: 'folder', folder: '/notes', brainId: BRAIN_ID },
    });
    wire.send({ id: 3, kind: 'processes', params: {} });
    expect(await wire.next()).toEqual({
      id: 3,
      ok: true,
      result: [{ pid: 7, kind: 'brain-server', brain: 'notes', startedAt: 'now' }],
    });
    wire.send({ id: 4, kind: 'menu-view', params: {} });
    expect(await wire.next()).toEqual({
      id: 4,
      ok: true,
      result: { openBrains: [BRAIN_ID], agents: [{ name: 'Plan', brainName: 'Notes' }] },
    });
    wire.send({ id: 5, kind: 'locate-brain', params: { brainId: BRAIN_ID } });
    expect(await wire.next()).toEqual({ id: 5, ok: true, result: { kind: 'not-found' } });
    wire.socket.destroy();
    expect(seen).toEqual([
      { mode: 'start-or-reuse', target: { kind: 'id', projectId: BRAIN_ID } },
      { projectId: BRAIN_ID },
    ]);
  });

  test('a host refuses an earlier request name as unknown and an earlier field name as a bad request, and its handler never runs', async () => {
    const seen: unknown[] = [];
    await start(startHandlers(seen));
    const wire = await greeted(currentHello);
    wire.send({
      id: 2,
      kind: 'start-project-server',
      params: { mode: 'start-or-reuse', target: { kind: 'id', brainId: BRAIN_ID } },
    });
    expect(await wire.next()).toEqual({
      id: 2,
      ok: false,
      error: { code: 'unsupported', message: 'Unknown request start-project-server.' },
    });
    wire.send({ id: 3, kind: 'locate-project', params: { brainId: BRAIN_ID } });
    expect(await wire.next()).toMatchObject({ id: 3, ok: false, error: { code: 'unsupported' } });
    wire.send({
      id: 4,
      kind: 'start-brain-server',
      params: { mode: 'start-or-reuse', target: { kind: 'id', projectId: BRAIN_ID } },
    });
    expect(await wire.next()).toEqual({
      id: 4,
      ok: false,
      error: {
        code: 'bad-request',
        message: 'projectId is the earlier name of brainId; send brainId.',
      },
    });
    wire.send({ id: 5, kind: 'locate-brain', params: { projectId: BRAIN_ID, brainId: BRAIN_ID } });
    expect(await wire.next()).toMatchObject({ id: 5, ok: false, error: { code: 'bad-request' } });
    wire.socket.destroy();
    expect(seen).toEqual([]);
  });

  test('folder states, offered bindings and folder events carry brain keys, inside each snapshot too', async () => {
    const offered: unknown[] = [];
    const snapshot = { projectUrl: URL_OF_BRAIN, folder: '/notes', phase: 'up-to-date' };
    const host = await start({
      'folder-states': () => [
        { projectUrl: URL_OF_BRAIN, folder: '/notes', projectDir: '/kb', state: snapshot },
        { projectUrl: URL_OF_BRAIN, folder: '/drafts', state: null },
      ],
      'import-bindings': (params) => {
        offered.push(params.bindings);
        return { imported: 1, carried: false };
      },
    });
    const current = await greeted(currentHello);
    current.send({ id: 2, kind: 'folder-states', params: {} });
    expect(await current.next()).toEqual({
      id: 2,
      ok: true,
      result: [
        {
          brainUrl: URL_OF_BRAIN,
          folder: '/notes',
          brainDir: '/kb',
          state: { brainUrl: URL_OF_BRAIN, folder: '/notes', phase: 'up-to-date' },
        },
        { brainUrl: URL_OF_BRAIN, folder: '/drafts', state: null },
      ],
    });
    current.send({
      id: 3,
      kind: 'import-bindings',
      params: { bindings: [{ brainUrl: 'u', folder: '/f' }] },
    });
    await current.next();
    expect(offered).toEqual([[{ projectUrl: 'u', folder: '/f' }]]);
    current.send({ id: 4, kind: 'subscribe', params: { topics: ['folders'] } });
    await current.next();
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    const heard = Promise.withResolvers<unknown>();
    client.onClose(() =>
      heard.reject(new Error('the subscriber closed before its folder event arrived')),
    );
    void heard.promise.catch(() => undefined);
    await client.subscribe(['folders'], (_topic, event) => heard.resolve(event));
    expect(await client.request('folder-states')).toEqual([
      { projectUrl: URL_OF_BRAIN, folder: '/notes', projectDir: '/kb', state: snapshot },
      { projectUrl: URL_OF_BRAIN, folder: '/drafts', state: null },
    ]);
    host.publish('folders', { kind: 'state', projectUrl: URL_OF_BRAIN, state: snapshot });
    expect(await current.next()).toEqual({
      topic: 'folders',
      event: {
        kind: 'state',
        brainUrl: URL_OF_BRAIN,
        state: { brainUrl: URL_OF_BRAIN, folder: '/notes', phase: 'up-to-date' },
      },
    });
    expect(await heard.promise).toEqual({
      kind: 'state',
      projectUrl: URL_OF_BRAIN,
      state: snapshot,
    });
    current.socket.destroy();
    client.close();
  });

  test('a binding that carries an earlier key is refused before the host sees it, even beside an equal brain key', async () => {
    const offered: unknown[] = [];
    await start({
      'import-bindings': (params) => {
        offered.push(params.bindings);
        return { imported: 1, carried: false };
      },
    });
    const wire = await greeted(currentHello);
    wire.send({
      id: 2,
      kind: 'import-bindings',
      params: { bindings: [{ brainUrl: 'u1', projectUrl: 'u2', folder: '/f' }] },
    });
    expect(await wire.next()).toMatchObject({ id: 2, ok: false, error: { code: 'bad-request' } });
    wire.send({
      id: 3,
      kind: 'import-bindings',
      params: { bindings: [{ brainUrl: 'u1', projectUrl: 'u1', folder: '/f' }] },
    });
    expect(await wire.next()).toMatchObject({
      id: 3,
      ok: false,
      error: {
        code: 'bad-request',
        message: 'projectUrl is the earlier name of brainUrl; send brainUrl.',
      },
    });
    wire.send({
      id: 4,
      kind: 'import-bindings',
      params: { bindings: [{ brainUrl: 'u1', folder: '/f' }] },
    });
    expect(await wire.next()).toMatchObject({ id: 4, ok: true });
    expect(offered).toEqual([[{ projectUrl: 'u1', folder: '/f' }]]);
    wire.socket.destroy();
  });

  test('a window list or snapshot under an earlier key is refused, and a conversion carries brainUrl', async () => {
    const windows: unknown[] = [];
    const offered: unknown[] = [];
    await start({
      'app-windows': (params) => {
        windows.push(params.projects);
        return null;
      },
      'import-bindings': (params) => {
        offered.push(params.bindings);
        return { imported: 1, carried: false };
      },
      'start-project-server': () => ({
        kind: 'failed',
        failure: {
          kind: 'project-converted',
          message: 'moved',
          conversion: { state: 'converted', projectUrl: URL_OF_BRAIN },
        },
      }),
    });
    const wire = await greeted(currentHello);
    const local = { kind: 'local', path: '/notes' };
    const reordered = { path: '/notes', kind: 'local' };
    wire.send({ id: 2, kind: 'app-windows', params: { projects: [local], brains: [reordered] } });
    expect(await wire.next()).toMatchObject({ id: 2, ok: false, error: { code: 'bad-request' } });
    wire.send({ id: 3, kind: 'app-windows', params: { brains: [local] } });
    expect(await wire.next()).toMatchObject({ id: 3, ok: true });
    expect(windows).toEqual([[local]]);
    wire.send({
      id: 4,
      kind: 'import-bindings',
      params: {
        bindings: [{ brainUrl: 'u1', folder: '/f', state: { brainUrl: 'u1', projectUrl: 'u2' } }],
      },
    });
    expect(await wire.next()).toMatchObject({ id: 4, ok: false, error: { code: 'bad-request' } });
    expect(offered).toEqual([]);
    wire.send({
      id: 5,
      kind: 'start-brain-server',
      params: { mode: 'start-or-reuse', target: { kind: 'folder', folder: '/notes' } },
    });
    expect(await wire.next()).toEqual({
      id: 5,
      ok: true,
      result: {
        kind: 'failed',
        failure: {
          kind: 'brain-converted',
          message: 'moved',
          conversion: { state: 'converted', brainUrl: URL_OF_BRAIN },
        },
      },
    });
    wire.socket.destroy();
  });

  test('a refusal keeps the field names the peer sent, an unexpected failure is not rewritten, and a malformed hello still gets the supported range', async () => {
    await start({
      'cancel-project-server-start': () => {
        throw new ControlError(
          'bad-request',
          'Invalid cancel-project-server-start request: projectId: Unrecognized key',
        );
      },
      'locate-project': () => {
        throw new Error('ENOENT: no such file, open /state/projects/locate-project/projectId');
      },
    });
    const wire = await greeted(currentHello);
    wire.send({
      id: 2,
      kind: 'cancel-brain-server-start',
      params: { waiterId: 'w', projectId: 'p' },
    });
    expect(await wire.next()).toMatchObject({
      id: 2,
      ok: false,
      error: { message: 'Invalid cancel-brain-server-start request: projectId: Unrecognized key' },
    });
    wire.send({ id: 3, kind: 'locate-brain', params: { brainId: 'b' } });
    expect(await wire.next()).toMatchObject({
      id: 3,
      ok: false,
      error: {
        code: 'failed',
        message: 'ENOENT: no such file, open /state/projects/locate-project/projectId',
      },
    });
    wire.socket.destroy();
    const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    for (const protocol of [
      JSON.stringify('x'.repeat(CONTROL_MAX_FRAME_BYTES - 80)),
      nested(100_000),
    ]) {
      const peer = await raw();
      peer.socket.write(
        `{"id":1,"kind":"hello","params":{"client":"app","protocol":${protocol}}}\n`,
      );
      expect(await peer.next()).toMatchObject({
        id: 1,
        ok: false,
        error: {
          code: 'unsupported',
          accepts: { min: expect.any(Number), max: CONTROL_PROTOCOL_VERSION },
        },
      });
      peer.socket.destroy();
    }
  });

  test('a brain-named failure reads as the earlier failure kind, a handler refusal names the brain spelling, and an unknown request stays unsupported', async () => {
    await start({
      'start-project-server': () => ({
        kind: 'failed',
        failure: { kind: 'project-database-missing', message: 'gone', databasePath: '/db' },
      }),
      'locate-project': () => {
        throw new ControlError(
          'bad-request',
          'Invalid locate-project request: projectId: Required',
        );
      },
      'app-windows': () => {
        throw new ControlError('bad-request', 'app-windows needs projects');
      },
    });
    const wire = await greeted(currentHello);
    wire.send({
      id: 2,
      kind: 'start-brain-server',
      params: { mode: 'start-or-reuse', target: { kind: 'folder', folder: '/notes' } },
    });
    expect(await wire.next()).toEqual({
      id: 2,
      ok: true,
      result: {
        kind: 'failed',
        failure: { kind: 'brain-database-missing', message: 'gone', databasePath: '/db' },
      },
    });
    for (const params of [{}, { brainId: 'projectId' }]) {
      wire.send({ id: 3, kind: 'locate-brain', params });
      expect(await wire.next()).toMatchObject({
        id: 3,
        ok: false,
        error: { code: 'bad-request', message: 'Invalid locate-brain request: brainId: Required' },
      });
    }
    wire.socket.write(
      `{"id":4,"kind":"locate-brain","params":{"deep":${'['.repeat(100_000)}${']'.repeat(100_000)}}}\n`,
    );
    expect(await wire.next()).toMatchObject({
      id: 4,
      ok: false,
      error: { code: 'bad-request', message: 'Invalid locate-brain request: brainId: Required' },
    });
    for (const [sent, message] of [
      ['projects', 'projects is the earlier name of brains; send brains.'],
      ['brains', 'app-windows needs brains'],
    ] as const) {
      wire.send({ id: 5, kind: 'app-windows', params: { [sent]: 'not a list' } });
      expect(await wire.next()).toMatchObject({ id: 5, ok: false, error: { message } });
    }
    wire.socket.destroy();
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    expect(
      await client.request('start-project-server', {
        mode: 'start-or-reuse',
        target: { kind: 'folder', folder: '/notes' },
      }),
    ).toEqual({
      kind: 'failed',
      failure: { kind: 'project-database-missing', message: 'gone', databasePath: '/db' },
    });
    await expect(client.request('toString')).rejects.toMatchObject({ code: 'unsupported' });
    client.close();
  });
});

describe.runIf(process.platform !== 'win32')('gateway owner confirmation', () => {
  const holdsRecord = {
    assess: () => ({ verdict: 'held' }),
    holds: (verdict: string) => verdict === 'held',
  };
  const replacedHolder = {
    assess: () => ({ verdict: 'replaced' }),
    holds: (verdict: string) => verdict === 'held',
  };

  function writeDiscovery(port: number, marks: { readonly draining?: boolean } = {}) {
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
        pid: process.pid,
        port,
        url: `http://127.0.0.1:${port}`,
        startedAt: new Date().toISOString(),
        host: 'app',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
        ...marks,
      }),
      { mode: 0o600 },
    );
  }

  test.each(['control', 'http'])(
    'an OSS client adopts the proven %s service and declines an explicit conflict',
    async (transport) => {
      const token = ensureGatewayToken(paths);
      const proof = {
        slot: 'oss',
        buildId: 'a'.repeat(64),
        service: { kind: 'configured', server: 'https://a.example' },
        instance: 'one',
      };
      const http = createHttpServer((req, res) => {
        const answer = answerGatewayOwnerProof(req.url ?? '', {
          ...hello(),
          port,
          protocol: CONTROL_PROTOCOL_VERSION,
          token,
          ...proof,
        });
        res.writeHead(answer === null ? 400 : 200).end(answer);
      });
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      onTestFinished(() => new Promise<void>((resolve) => http.close(() => resolve())));
      const address = http.address();
      if (!address || typeof address === 'string') throw new Error('missing TCP listener');
      const port = address.port;
      if (transport === 'control')
        server = await serveControlSocket(paths, {
          hello: () => ({ ...hello(), port, ...proof }),
          handlers: {},
        });
      writeDiscovery(port);
      const inspect = (explicitOrigin?: string) =>
        inspectLiveGateway(paths, {
          client: 'pipe',
          version: '1',
          lock: holdsRecord,
          expectation: { slot: 'oss', buildId: proof.buildId, explicitOrigin },
        });
      for (const explicit of [undefined, 'https://a.example']) {
        expect(await inspect(explicit)).toMatchObject({ kind: 'live', owner: proof });
      }
      expect(await inspect('https://b.example')).toMatchObject({ kind: 'conflict' });
    },
  );

  test('OSS discovery failures are reported on request and otherwise refuse inspection', async () => {
    writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
    const options = {
      client: 'cli',
      version: '1',
      lock: holdsRecord,
      expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
    } as const;
    await expect(inspectLiveGateway(paths, options)).resolves.toMatchObject({
      kind: 'unverified',
      error: { cause: { message: expect.stringContaining(paths.discoveryPath) } },
    });
    await expect(inspectGatewayOwner(paths, options)).rejects.toBeInstanceOf(GatewayConflictError);
    await expect(
      inspectGatewayOwner(paths, { ...options, reportReadFailure: true }),
    ).resolves.toMatchObject({
      kind: 'read-failure',
      message: expect.stringContaining(paths.discoveryPath),
    });
  });

  test('an OSS caller rejects a live legacy owner with no proof', async () => {
    await start();
    writeDiscovery(24819);
    ensureGatewayToken(paths);
    expect(
      await inspectLiveGateway(paths, {
        client: 'pipe',
        version: '1',
        lock: holdsRecord,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
      }),
    ).toMatchObject({ kind: 'conflict' });
  });

  test('an OSS caller whose owner challenge the agent sandbox refuses is told it is blocked', async () => {
    writeDiscovery(24819);
    ensureGatewayToken(paths);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect EPERM'), { code: 'EPERM' }),
      }),
    );
    onTestFinished(() => fetchSpy.mockRestore());
    const state = await inspectLiveGateway(paths, {
      client: 'pipe',
      version: '1',
      lock: holdsRecord,
      expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(state).toEqual({ kind: 'blocked' });
  });

  test('an OSS caller finds a discovery record it cannot read yet unverified, with the read failure as its cause', async () => {
    writeFileSync(paths.discoveryPath, '', { mode: 0o600 });
    const options = {
      client: 'pipe',
      version: '1',
      lock: holdsRecord,
      expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
    } as const;
    const state = await inspectLiveGateway(paths, options);
    expect(state).toMatchObject({
      kind: 'unverified',
      error: { cause: { message: expect.stringContaining(paths.discoveryPath) } },
    });
    await expect(inspectGatewayOwner(paths, options)).rejects.toMatchObject({
      cause: { message: expect.stringContaining(paths.discoveryPath) },
    });
  });

  test('an OSS caller whose owner challenge gets no answer finds the host unverified, not in conflict', async () => {
    writeDiscovery(24819);
    ensureGatewayToken(paths);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'));
    onTestFinished(() => fetchSpy.mockRestore());
    const state = await inspectLiveGateway(paths, {
      client: 'pipe',
      version: '1',
      lock: holdsRecord,
      expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ kind: 'unverified' });
  });

  test('a host answering on the control socket with the recorded pid and port is confirmed', async () => {
    await start();
    writeDiscovery(24819);
    const confirmed = await confirmGatewayOwner(paths, {
      client: 'pipe',
      version: '1',
      lock: holdsRecord,
    });
    expect(confirmed?.discovery.port).toBe(24819);
    confirmed?.control.close();
  });

  test('a discovery file whose port the live host does not own is not confirmed', async () => {
    await start();
    writeDiscovery(24820);
    expect(
      await confirmGatewayOwner(paths, { client: 'pipe', version: '1', lock: holdsRecord }),
    ).toBeNull();
  });

  test('a discovery file with no live control socket is not confirmed', async () => {
    writeDiscovery(24819);
    expect(
      await confirmGatewayOwner(paths, { client: 'pipe', version: '1', lock: holdsRecord }),
    ).toBeNull();
  });

  test('a live host whose record is marked draining reads as stopping with its pid, and no control connection is opened while its control socket still answers', async () => {
    const host = await start();
    let accepted = 0;
    host.server.on('connection', () => {
      accepted += 1;
    });
    writeDiscovery(24819);
    const answering = await inspectGatewayOwner(paths, {
      client: 'cli',
      version: '1',
      lock: holdsRecord,
    });
    expect(answering.kind).toBe('owner');
    if (answering.kind === 'owner') answering.control.close();
    expect(accepted).toBe(1);
    writeDiscovery(24819, { draining: true });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'stopping',
      pid: process.pid,
    });
    expect(
      await confirmGatewayOwner(paths, { client: 'pipe', version: '1', lock: holdsRecord }),
    ).toBeNull();
    expect(accepted).toBe(1);
  });

  test('a live host whose record is marked draining reads as stopping once nothing answers on its control socket, where the same record unmarked reads as unverified', async () => {
    writeDiscovery(24819);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({
      kind: 'unverified',
      pid: process.pid,
    });
    writeDiscovery(24819, { draining: true });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'stopping',
      pid: process.pid,
    });
  });

  test('a live host that cannot be verified reads as unverified with its cause, not as no host', async () => {
    await start();
    writeDiscovery(24820);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'unverified',
      pid: process.pid,
      cause: 'Its control socket answered for a different host process.',
      category: 'different-owner',
    });
    await server?.close();
    server = undefined;
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({
      kind: 'unverified',
      pid: process.pid,
    });
  });

  type Hello = Readonly<Record<string, unknown>>;

  const helloWith =
    (change: Hello) =>
    (message: Hello): Hello => ({
      ...message,
      params: { ...(message.params as Hello), ...change },
    });

  async function answerHello(answer: (socket: Socket, hello: Hello) => void): Promise<Hello[]> {
    const received: Hello[] = [];
    await serveAtControlSocket((socket) =>
      socket.once('data', (chunk: Buffer) => {
        const hello = JSON.parse(chunk.toString('utf8').split('\n')[0] ?? '') as Hello;
        received.push(hello);
        answer(socket, hello);
      }),
    );
    return received;
  }

  const olderHelloReply =
    (version: number) =>
    (greeting: Hello): Hello =>
      (greeting.params as Hello).protocol === version
        ? { id: greeting.id, ok: true, result: { protocol: version, ...hello() } }
        : {
            id: greeting.id,
            ok: false,
            error: {
              code: 'unsupported',
              message: 'Protocol not supported.',
              accepts: { min: version, max: version },
            },
          };
  const versionOneHelloReply = olderHelloReply(1);

  test('a client needing typed account-token answers refuses a version 1 host at hello', async () => {
    const received = await answerHello((socket, greeting) => {
      socket.write(`${JSON.stringify(versionOneHelloReply(greeting))}\n`);
    });
    await expect(
      connectControlSocket(paths.controlSocketPath, { client: 'app', version: 'new' }),
    ).rejects.toMatchObject({ code: 'unsupported', accepts: { min: 1, max: 1 } });
    expect(received).toMatchObject([
      { kind: 'hello', params: { protocol: CONTROL_PROTOCOL_VERSION } },
    ]);
  });

  test.each([1, CONTROL_PROTOCOL_VERSION - 1])(
    'only replacement inspection can confirm a version %i host for draining',
    async (version) => {
      const received = await answerHello((socket, greeting) => {
        socket.write(`${JSON.stringify(olderHelloReply(version)(greeting))}\n`);
      });
      writeDiscovery(24819);
      expect(
        await inspectGatewayOwner(paths, { client: 'app', version: 'new', lock: holdsRecord }),
      ).toMatchObject({
        kind: 'unverified',
        category: 'unsupported-control-protocol',
      });
      const owner = await inspectGatewayOwner(paths, {
        client: 'app',
        version: 'new',
        lock: holdsRecord,
        allowOlderProtocolForDrain: true,
      });
      expect(owner.kind).toBe('older-owner');
      if (owner.kind === 'older-owner') owner.control.close();
      expect(received.map((greeting) => (greeting.params as Hello).protocol)).toEqual([
        CONTROL_PROTOCOL_VERSION,
        CONTROL_PROTOCOL_VERSION,
        version,
      ]);
      await expect(
        confirmGatewayOwner(paths, { client: 'app', version: 'new', lock: holdsRecord }),
      ).resolves.toBeNull();
    },
  );

  test('a live host that speaks only an older control protocol reads as an older gateway, and is not proved over HTTP', async () => {
    const older = CONTROL_PROTOCOL_VERSION - 1;
    await answerHello((socket, greeting) => {
      socket.write(`${JSON.stringify(olderHelloReply(older)(greeting))}\n`);
    });
    writeDiscovery(24819);
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: 'new', lock: holdsRecord }),
    ).toEqual({
      kind: 'older',
      pid: process.pid,
    });
    expect(
      await inspectLiveGateway(paths, {
        client: 'cli',
        version: 'new',
        lock: holdsRecord,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
      }),
    ).toEqual({
      kind: 'older',
      pid: process.pid,
    });
  });

  test('a newer control protocol refuses OSS with too-new while allowing non-OSS callers to fall through to HTTP owner proof', async () => {
    const newer = CONTROL_PROTOCOL_VERSION + 1;
    await answerHello((socket, greeting) => {
      socket.write(`${JSON.stringify(olderHelloReply(newer)(greeting))}\n`);
    });
    const token = ensureGatewayToken(paths);
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const addr = server.address();
      if (!addr || typeof addr === 'string' || !req.url) {
        res.writeHead(404).end();
        return;
      }
      const proof = answerGatewayOwnerProof(req.url, {
        token,
        pid: process.pid,
        port: addr.port,
        protocol: newer,
      });
      res.writeHead(proof ? 200 : 400, { 'content-type': 'application/json' }).end(proof ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing bound address');
    writeDiscovery(addr.port);
    expect(
      await inspectLiveGateway(paths, {
        client: 'cli',
        version: '1',
        lock: holdsRecord,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
      }),
    ).toEqual({ kind: 'too-new', pid: process.pid });
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({ kind: 'live', discovery: { port: addr.port } });
  });

  test('an OSS caller whose control socket is unanswered preserves older from an HTTP owner proof', async () => {
    const token = ensureGatewayToken(paths);
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const addr = server.address();
      if (!addr || typeof addr === 'string' || !req.url) {
        res.writeHead(404).end();
        return;
      }
      const proof = answerGatewayOwnerProof(req.url, {
        token,
        pid: process.pid,
        port: addr.port,
        protocol: CONTROL_PROTOCOL_VERSION - 1,
      });
      res.writeHead(proof ? 200 : 400, { 'content-type': 'application/json' }).end(proof ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing bound address');
    writeDiscovery(addr.port);
    expect(
      await inspectLiveGateway(paths, {
        client: 'cli',
        version: '1',
        lock: holdsRecord,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
      }),
    ).toEqual({ kind: 'older', pid: process.pid });
  });

  test('an app connection opened only to drain a version 1 host answers its questions at once', async () => {
    const { promise: answered, resolve: answerReceived } = Promise.withResolvers<Hello>();
    await serveAtControlSocket((socket) => {
      let pending = '';
      socket.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          const message = JSON.parse(pending.slice(0, newline)) as Hello;
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
          if (message.replyTo === 'update') answerReceived(message);
          if (message.kind !== 'hello') continue;
          const reply = `${JSON.stringify(versionOneHelloReply(message))}\n`;
          const ask = { ask: 'update', kind: 'update-from-cli', params: { install: true } };
          socket.write(
            (message.params as Hello).protocol === 1 ? `${reply}${JSON.stringify(ask)}\n` : reply,
          );
        }
      });
    });
    writeDiscovery(24819);
    const owner = await inspectGatewayOwner(paths, {
      client: 'app',
      version: 'new',
      lock: holdsRecord,
      allowOlderProtocolForDrain: true,
    });
    onTestFinished(() => {
      if (owner.kind === 'older-owner') owner.control.close();
    });
    expect(owner.kind).toBe('older-owner');
    expect(await answered).toEqual({ replyTo: 'update', result: null });
  });

  test.each([
    [{ pid: process.pid + 1 }, 'different-owner'],
    [{ port: 24820 }, 'different-owner'],
    [{ protocol: 2 }, 'unsupported-control-protocol'],
  ])(
    'a version 1 replacement handshake rechecks its owner and protocol (%j)',
    async (change, category) => {
      await answerHello((socket, greeting) => {
        socket.write(
          `${JSON.stringify(
            (greeting.params as Hello).protocol === 1
              ? { id: greeting.id, ok: true, result: { protocol: 1, ...hello(), ...change } }
              : {
                  id: greeting.id,
                  ok: false,
                  error: {
                    code: 'unsupported',
                    message: 'Protocol not supported.',
                    accepts: { min: 1, max: 1 },
                  },
                },
          )}\n`,
        );
      });
      writeDiscovery(24819);
      expect(
        await inspectGatewayOwner(paths, {
          client: 'app',
          version: 'new',
          lock: holdsRecord,
          allowOlderProtocolForDrain: true,
        }),
      ).toMatchObject({ kind: 'unverified', category });
    },
  );

  function forwardRewritingFirstLine(
    from: Socket,
    to: Socket,
    rewrite: () => (line: Hello) => Hello,
  ): void {
    let pending: string | null = '';
    from.on('data', (chunk: Buffer) => {
      if (pending === null) {
        to.write(chunk);
        return;
      }
      pending += chunk.toString('utf8');
      const newline = pending.indexOf('\n');
      if (newline < 0) return;
      const first = rewrite()(JSON.parse(pending.slice(0, newline)) as Hello);
      to.write(`${JSON.stringify(first)}\n${pending.slice(newline + 1)}`);
      pending = null;
    });
  }

  async function hostBehindHelloRewrite(): Promise<{
    rewrite(next: (hello: Hello) => Hello, reply?: (reply: Hello) => Hello): void;
  }> {
    const upstreamHome = mkdtempSync(join(tmpdir(), 'ok-ctl-'));
    chmodSync(upstreamHome, 0o700);
    const upstream = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, upstreamHome);
    ensurePrivateRunDir(upstream);
    const host = await serveControlSocket(upstream, { hello, handlers: {} });
    onTestFinished(async () => {
      await host.close();
      rmSync(upstreamHome, { recursive: true, force: true });
    });
    const unchanged = (message: Hello): Hello => message;
    let rewriteHello = unchanged;
    let rewriteReply = unchanged;
    await serveAtControlSocket((client) => {
      const peer = connect(upstream.controlSocketPath);
      const end = () => {
        client.destroy();
        peer.destroy();
      };
      peer.on('error', end).once('close', end);
      client.on('error', end).once('close', end);
      forwardRewritingFirstLine(peer, client, () => rewriteReply);
      forwardRewritingFirstLine(client, peer, () => rewriteHello);
    });
    return {
      rewrite: (next, reply = unchanged) => {
        rewriteHello = next;
        rewriteReply = reply;
      },
    };
  }

  const shiftedRange =
    (by: number) =>
    (reply: Hello): Hello => {
      const error = reply.error as { accepts?: { min: number; max: number } } | undefined;
      const accepts = error?.accepts;
      return accepts === undefined
        ? reply
        : {
            ...reply,
            error: { ...error, accepts: { min: accepts.min + by, max: accepts.max + by } },
          };
    };

  test('a live host that refuses a hello because its protocols all lie above the client is a newer host, not one that cannot be verified, no host or a confirmed owner', async () => {
    const proxy = await hostBehindHelloRewrite();
    writeDiscovery(24819);
    const forwarded = await inspectGatewayOwner(paths, {
      client: 'cli',
      version: '1',
      lock: holdsRecord,
    });
    expect(forwarded.kind).toBe('owner');
    if (forwarded.kind === 'owner') forwarded.control.close();
    proxy.rewrite(helloWith({ protocol: CONTROL_PROTOCOL_VERSION - 1 }), shiftedRange(1));
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'too-new',
      version: null,
      pid: process.pid,
      cause: `It is newer than this build: it accepts control protocols ${CONTROL_PROTOCOL_VERSION + 1} through ${CONTROL_PROTOCOL_VERSION + 1}, and this build uses ${CONTROL_PROTOCOL_VERSION}.`,
    });
  });

  test.each([
    [
      'a protocol above every one it accepts',
      helloWith({ protocol: CONTROL_PROTOCOL_VERSION + 1 }),
      shiftedRange(-1),
      `It is older than this build: it accepts control protocols ${CONTROL_PROTOCOL_VERSION - 1} through ${CONTROL_PROTOCOL_VERSION - 1}, and this build uses ${CONTROL_PROTOCOL_VERSION}.`,
      { olderProtocol: true },
    ],
    [
      'a client kind it does not know',
      helloWith({ client: 'menubar' }),
      undefined,
      `It refused the hello this build sent (client cli, control protocol ${CONTROL_PROTOCOL_VERSION}) and sent no protocol range.`,
      {},
    ],
  ])(
    'a live host that refuses a hello for %s is older than the client, so it reads as unverified with only the facts of the refusal as its cause, never as a newer host',
    async (_, refuse, reply, cause, marks) => {
      const proxy = await hostBehindHelloRewrite();
      writeDiscovery(24819);
      proxy.rewrite(refuse, reply);
      expect(
        await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
      ).toEqual({
        kind: 'unverified',
        pid: process.pid,
        cause,
        category: 'unsupported-control-protocol',
        ...marks,
      });
    },
  );

  test.each([
    [
      'lies wholly above this build',
      { min: CONTROL_PROTOCOL_VERSION + 1, max: CONTROL_PROTOCOL_VERSION + 3 },
      'too-new',
      `It is newer than this build: it accepts control protocols ${CONTROL_PROTOCOL_VERSION + 1} through ${CONTROL_PROTOCOL_VERSION + 3}, and this build uses ${CONTROL_PROTOCOL_VERSION}.`,
    ],
    [
      'includes this build',
      { min: CONTROL_PROTOCOL_VERSION - 1, max: CONTROL_PROTOCOL_VERSION + 1 },
      'unverified',
      `It accepts control protocols ${CONTROL_PROTOCOL_VERSION - 1} through ${CONTROL_PROTOCOL_VERSION + 1}, including this build's ${CONTROL_PROTOCOL_VERSION}, yet refused the hello this build sent (client cli).`,
    ],
    [
      'starts at this build',
      { min: CONTROL_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION + 2 },
      'unverified',
      `It accepts control protocols ${CONTROL_PROTOCOL_VERSION} through ${CONTROL_PROTOCOL_VERSION + 2}, including this build's ${CONTROL_PROTOCOL_VERSION}, yet refused the hello this build sent (client cli).`,
    ],
    [
      'is inverted',
      { min: CONTROL_PROTOCOL_VERSION + 2, max: CONTROL_PROTOCOL_VERSION },
      'unverified',
      `It refused the hello this build sent (client cli, control protocol ${CONTROL_PROTOCOL_VERSION}) with a protocol range this build cannot read.`,
    ],
    [
      'ends at this build',
      { min: CONTROL_PROTOCOL_VERSION - 1, max: CONTROL_PROTOCOL_VERSION },
      'unverified',
      `It accepts control protocols ${CONTROL_PROTOCOL_VERSION - 1} through ${CONTROL_PROTOCOL_VERSION}, including this build's ${CONTROL_PROTOCOL_VERSION}, yet refused the hello this build sent (client cli).`,
    ],
    [
      'has an end that is not a whole number',
      { min: CONTROL_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION + 0.5 },
      'unverified',
      `It refused the hello this build sent (client cli, control protocol ${CONTROL_PROTOCOL_VERSION}) with a protocol range this build cannot read.`,
    ],
    [
      'is null, not an object',
      null,
      'unverified',
      `It refused the hello this build sent (client cli, control protocol ${CONTROL_PROTOCOL_VERSION}) with a protocol range this build cannot read.`,
    ],
  ])(
    'a refusal whose range %s reads by that range, naming both ends in its cause or that it cannot be read',
    async (_, accepts, kind, cause) => {
      await answerHello((socket, hello) =>
        socket.write(
          `${JSON.stringify({ id: hello.id, ok: false, error: { code: 'unsupported', message: 'refused', accepts } })}\n`,
        ),
      );
      writeDiscovery(24819);
      expect(
        await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
      ).toMatchObject({
        kind,
        pid: process.pid,
        cause,
      });
    },
  );

  test('a hello refusal is read by the accepted range the host sends, not by its message text', async () => {
    await answerHello((socket, hello) =>
      socket.write(
        `${JSON.stringify({
          id: hello.id,
          ok: false,
          error: {
            code: 'unsupported',
            message: `Protocol ${CONTROL_PROTOCOL_VERSION} is not supported; this host accepts ${CONTROL_PROTOCOL_VERSION + 1} through ${CONTROL_PROTOCOL_VERSION + 1}.`,
          },
        })}\n`,
      ),
    );
    writeDiscovery(24819);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({
      kind: 'unverified',
      pid: process.pid,
    });
  });

  test('a live host that rejects the hello with a code other than unsupported still reads as unverified', async () => {
    const proxy = await hostBehindHelloRewrite();
    proxy.rewrite(({ kind: _kind, ...message }) => message);
    writeDiscovery(24819);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'unverified',
      pid: process.pid,
      cause: 'Missing id, kind or params.',
      category: 'control-failure',
    });
  });

  test.each([
    [
      'drops the connection on hello',
      (socket: Socket) => socket.destroy(),
      undefined,
      'control-failure',
    ],
    ['never answers the hello', () => undefined, 250, 'control-unanswered'],
    [
      'answers the hello with something that is not a hello',
      (socket: Socket, hello: Hello) =>
        socket.write(`${JSON.stringify({ id: hello.id, ok: true, result: 'hello' })}\n`),
      undefined,
      'control-failure',
    ],
  ] as const)(
    'a live host whose control socket %s still reads as unverified',
    async (_, answer, timeoutMs, category) => {
      const received = await answerHello(answer);
      writeDiscovery(24819);
      expect(
        await inspectGatewayOwner(paths, {
          client: 'cli',
          version: '1',
          lock: holdsRecord,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }),
      ).toMatchObject({ kind: 'unverified', pid: process.pid, category });
      await vi.waitFor(() => expect(received.map((message) => message.kind)).toEqual(['hello']), {
        timeout: 2_000,
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a live host whose control socket refuses connections reads as unverified, as control-unanswered',
    async () => {
      const listener = spawn(
        process.execPath,
        [
          '-e',
          `require('node:net').createServer().listen(${JSON.stringify(paths.controlSocketPath)}, () => process.stdout.write('ready'))`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const exited = new Promise((resolve) => listener.once('exit', resolve));
      onTestFinished(() => {
        if (listener.exitCode === null && listener.signalCode === null) listener.kill('SIGKILL');
      });
      await new Promise((resolve) => listener.stdout?.once('data', resolve));
      chmodSync(paths.controlSocketPath, 0o600);
      listener.kill('SIGKILL');
      await exited;
      writeDiscovery(24819);
      expect(
        await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
      ).toMatchObject({
        kind: 'unverified',
        pid: process.pid,
        category: 'control-unanswered',
      });
    },
  );

  test('a discovery file whose process is gone reads as no host', async () => {
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
        pid: 2 ** 22 + 1,
        port: 24819,
        url: 'http://127.0.0.1:24819',
        startedAt: new Date().toISOString(),
        host: 'app',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
      }),
      { mode: 0o600 },
    );
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'none',
    });
  });

  test('a live host writing a newer discovery format reads as too new, not as no host', async () => {
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: process.pid }),
      { mode: 0o600 },
    );
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'too-new',
      version: GATEWAY_DISCOVERY_VERSION + 1,
      pid: process.pid,
    });
    expect(
      await confirmGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toBeNull();
  });

  test('no discovery file reads as no host', async () => {
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'none',
    });
  });
  test('a live host proven on its control socket is the owner without the lock being asked, and the lock is asked once nothing answers there', async () => {
    await start();
    writeDiscovery(24819);
    const asked: number[] = [];
    const askedLock = {
      assess: (holder: { readonly pid: number }) => {
        asked.push(holder.pid);
        return { verdict: 'replaced' };
      },
      holds: (verdict: string) => verdict === 'held',
    };
    const proven = await inspectGatewayOwner(paths, {
      client: 'cli',
      version: '1',
      lock: askedLock,
    });
    expect(proven.kind).toBe('owner');
    if (proven.kind === 'owner') proven.control.close();
    expect(asked).toEqual([]);
    await server?.close();
    server = undefined;
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: askedLock }),
    ).toEqual({ kind: 'none' });
    expect(asked).toEqual([process.pid]);
  });

  test('a draining record whose live process the lock does not hold as its writer reads as no host, and no control connection is opened', async () => {
    const host = await start();
    let accepted = 0;
    host.server.on('connection', () => {
      accepted += 1;
    });
    writeDiscovery(24819);
    const answering = await inspectGatewayOwner(paths, {
      client: 'cli',
      version: '1',
      lock: holdsRecord,
    });
    expect(answering.kind).toBe('owner');
    if (answering.kind === 'owner') answering.control.close();
    expect(accepted).toBe(1);
    writeDiscovery(24819, { draining: true });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({ kind: 'stopping', pid: process.pid });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: replacedHolder }),
    ).toEqual({ kind: 'none' });
    expect(accepted).toBe(1);
  });

  test('a record that cannot be verified reads as no host where the lock does not hold its live process as the writer, whether or not its control socket answers', async () => {
    writeDiscovery(24819);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({ kind: 'unverified', pid: process.pid, category: 'unsafe-control-socket' });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: replacedHolder }),
    ).toEqual({ kind: 'none' });
    await start();
    writeDiscovery(24820);
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({ kind: 'unverified', pid: process.pid, category: 'different-owner' });
    expect(
      await inspectGatewayOwner(paths, { client: 'cli', version: '1', lock: replacedHolder }),
    ).toEqual({ kind: 'none' });
  });

  test('a live process the lock does not hold as the record writer is no live gateway, and its recorded port is not asked for an owner proof', async () => {
    const proofRequests: string[] = [];
    const listener = createHttpServer((request, response) => {
      proofRequests.push(request.url ?? '');
      response.writeHead(404).end();
    });
    onTestFinished(() => new Promise<void>((resolve) => listener.close(() => resolve())));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('no port to record');
    ensureGatewayToken(paths);
    writeDiscovery(address.port);
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({ kind: 'none' });
    expect(proofRequests).toHaveLength(1);
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: '1', lock: replacedHolder }),
    ).toEqual({ kind: 'none' });
    expect(proofRequests).toHaveLength(1);
  });

  test('a host whose control socket cannot be reached is live when it proves over HTTP that it speaks this control protocol, and older when its proof names none, as an earlier build answers', async () => {
    const token = ensureGatewayToken(paths);
    let answersAsEarlierBuild = false;
    const listener = createHttpServer((request, response) => {
      const port = (listener.address() as { port: number }).port;
      const answer = answerGatewayOwnerProof(request.url ?? '', {
        token,
        pid: process.pid,
        port,
        protocol: CONTROL_PROTOCOL_VERSION,
      });
      if (answer === null) {
        response.writeHead(400).end();
        return;
      }
      const { protocol: _named, ...earlier } = JSON.parse(answer) as Record<string, unknown>;
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(answersAsEarlierBuild ? JSON.stringify(earlier) : answer);
    });
    onTestFinished(() => new Promise<void>((resolve) => listener.close(() => resolve())));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('no port to record');
    writeDiscovery(address.port);
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toMatchObject({ kind: 'live', token, discovery: { pid: process.pid, port: address.port } });
    answersAsEarlierBuild = true;
    expect(
      await inspectLiveGateway(paths, { client: 'cli', version: '1', lock: holdsRecord }),
    ).toEqual({
      kind: 'older',
      pid: process.pid,
    });
  });
});

test('a lost control reply is possibly applied and a subsequent call is unsent', async () => {
  let applied = 0;
  const first = Promise.withResolvers<void>();
  const host = await start({
    change: () => {
      applied++;
      first.resolve();
      return new Promise(() => {});
    },
  });
  const client = await connectControlSocket(paths.controlSocketPath, {
    client: 'cli',
    version: '1',
  });
  const lost = expect(client.request('change')).rejects.toMatchObject({
    delivery: 'possibly-applied',
  });
  await first.promise;
  await host.close();
  server = undefined;
  await lost;
  await expect(client.request('change')).rejects.toMatchObject({ delivery: 'unsent' });
  expect(applied).toBe(1);
});
