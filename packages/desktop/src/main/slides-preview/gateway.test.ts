import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { Socket } from 'node:net';
import { expect, test, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { getLogger } from '../desktop-logger.ts';
import { createPreviewGateway } from './gateway.ts';
import { PreviewManager } from './manager.ts';
import { ADMITTED_PREVIEW_PATHS, REFUSED_PREVIEW_PATHS } from './preview-paths.test-helper.ts';

test('refuses a parent address with a document path', () => {
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => {
    throw new Error('No runtime requested');
  });
  expect(() => createPreviewGateway({ manager, parentOrigin: 'http://localhost/deck' })).toThrow(
    'Invalid parent origin',
  );
});

test('closing a viewer response closes its unfinished compiler resource stream', async () => {
  let disconnected = false;
  const compiler = createServer((_request, response) => {
    response.once('close', () => {
      disconnected = true;
    });
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.write('partial resource');
  });
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (!address || typeof address === 'string') throw new Error('Compiler listener missing');
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => ({
    id: 'runtime',
    port: address.port,
    preset: 'default',
    isAlive: () => true,
    upstreamToken: 'token',
    update: async () => {},
    stop: async () => {},
  }));
  await manager.publish({
    projectId: 'project',
    docId: 'deck',
    epoch: 'epoch',
    seq: 0,
    name: 'deck',
    content: '---\nslides: true\n---\n# Deck\n',
    assets: [],
  });
  const lease = await manager.open('project', 'deck', 'alice');
  const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
  await new Promise<void>((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const listener = gateway.server.address();
  if (!listener || typeof listener === 'string') throw new Error('Gateway listener missing');
  let client: ReturnType<typeof request> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      client = request(
        { hostname: '127.0.0.1', port: listener.port, headers: { host: lease.hostname } },
        (response) => {
          response.once('data', () => {
            response.destroy();
            resolve();
          });
        },
      );
      client.on('error', reject);
      client.end();
    });
    await expect.poll(() => disconnected).toBe(true);
  } finally {
    client?.destroy();
    compiler.closeAllConnections();
    await gateway.close();
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
});

test('logs compiler error statuses and failed requests once per interval without the query', async () => {
  const compiler = createServer((_request, response) => response.writeHead(500).end('boom'));
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (!address || typeof address === 'string') throw new Error('Compiler listener missing');
  let port = address.port;
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => ({
    id: 'runtime',
    get port() {
      return port;
    },
    preset: 'default',
    isAlive: () => true,
    upstreamToken: 'token',
    update: async () => {},
    stop: async () => {},
  }));
  await manager.publish({
    projectId: 'project',
    docId: 'deck',
    epoch: 'epoch',
    seq: 0,
    name: 'deck',
    content: '---\nslides: true\n---\n# Deck\n',
    assets: [],
  });
  const lease = await manager.open('project', 'deck', 'alice');
  const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
  await new Promise<void>((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const listener = gateway.server.address();
  if (!listener || typeof listener === 'string') throw new Error('Gateway listener missing');
  const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
  const status = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', port: listener.port, path, headers: { host: lease.hostname } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
  try {
    expect(await status('/@slidev/title-renderer.md?import')).toBe(500);
    expect(await status('/@slidev/title-renderer.md?import&t=2')).toBe(500);
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
    port = 1;
    expect(await status('/@slidev/title-renderer.md?import')).toBe(502);
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'cloud.slides.upstream.status',
        status: 500,
        path: '/@slidev/title-renderer.md',
      },
      {
        event: 'cloud.slides.upstream.failed',
        path: '/@slidev/title-renderer.md',
        err: expect.objectContaining({ code: 'ECONNREFUSED' }),
      },
    ]);
  } finally {
    warn.mockRestore();
    compiler.closeAllConnections();
    await gateway.close();
    if (compiler.listening) await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
});

test('refuses compiler control, raw source and package metadata before forwarding resources', async () => {
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => ({
    id: 'runtime',
    port: 1,
    preset: 'default',
    isAlive: () => true,
    upstreamToken: 'fixture-token',
    update: async () => {},
    stop: async () => {},
  }));
  await manager.publish({
    projectId: 'project',
    docId: 'deck',
    epoch: 'epoch',
    seq: 0,
    name: 'deck',
    content: '---\nslides: true\n---\n# Deck\n',
    assets: [],
  });
  const lease = await manager.open('project', 'deck', 'alice');
  const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
  await new Promise<void>((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const address = gateway.server.address();
  if (!address || typeof address === 'string') throw new Error('Gateway fixture missing');
  const status = (path: string, method = 'GET') =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: address.port,
          path,
          method,
          headers: { host: lease.hostname },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
  try {
    for (const path of [
      '/__open-in-editor?file=/etc/passwd',
      '/__other-control',
      '/assets/image.png?url',
      '/@slidev-monaco-types/load?root=/etc',
      '/deck.md',
      '/deck.md?raw',
      '/@fs/secret?%72aw',
      '/package.json',
      '/asset.js.map',
      '/__unocss/',
      ...REFUSED_PREVIEW_PATHS,
    ])
      expect(await status(path), path).toBe(404);
    expect(await status('/', 'POST')).toBe(405);
    for (const path of [
      '/@slidev/title-renderer.md?import',
      '/deck.md__slidev_1.md',
      '/deck.md__slidev_1.md?import&t=1',
      '/@Roadmap.md__slidev_1.md?import',
    ])
      expect(await status(path), path).toBe(502);
    for (const path of ADMITTED_PREVIEW_PATHS) expect(await status(path), path).toBe(502);
  } finally {
    await gateway.close();
  }
});

test.each([
  ['oversized', 'viewer'],
  ['malformed', 'viewer'],
  ['malformed', 'compiler'],
] as const)(
  'a %s %s frame closes both sockets without killing the gateway',
  async (kind, sender) => {
    const compiler = createServer((_request, response) => response.end('alive'));
    const hmr = new WebSocketServer({ server: compiler });
    let compilerWire: Socket | undefined;
    compiler.on('upgrade', (_request, socket) => {
      compilerWire = socket;
    });
    await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
    const address = compiler.address();
    if (!address || typeof address === 'string') throw new Error('Missing compiler port');
    const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => ({
      id: 'runtime',
      port: address.port,
      preset: 'default',
      isAlive: () => true,
      upstreamToken: 'token',
      update: async () => {},
      stop: async () => {},
    }));
    await manager.publish({
      projectId: 'project',
      docId: 'deck',
      epoch: 'epoch',
      seq: 0,
      name: 'deck',
      content: '---\nslides: true\n---\n# Deck\n',
      assets: [],
    });
    const lease = await manager.open('project', 'deck', 'alice');
    const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
    await new Promise<void>((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
    const listener = gateway.server.address();
    if (!listener || typeof listener === 'string') throw new Error('Missing gateway port');
    const connected = once(hmr, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${listener.port}/`, 'vite-hmr', {
      headers: { host: lease.hostname, origin: `http://${lease.hostname}` },
    });
    client.on('error', () => {});
    let wire: Socket | undefined;
    client.once('upgrade', (response) => {
      wire = response.socket;
    });
    try {
      await once(client, 'open');
      const [upstream] = (await connected) as [WebSocket];
      upstream.on('error', () => {});
      const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
      const upstreamClosed = new Promise<void>((resolve) =>
        upstream.once('close', () => resolve()),
      );
      if (kind === 'oversized') client.send('x'.repeat(2048));
      else {
        const writer = sender === 'compiler' ? compilerWire : wire;
        if (!writer) throw new Error('Missing owned WebSocket wire');
        writer.write(Buffer.from(sender === 'compiler' ? [0xc1, 0x00] : [0xc1, 0x80, 0, 0, 0, 0]));
      }
      await Promise.all([closed, upstreamClosed]);
      expect(client.readyState).toBe(WebSocket.CLOSED);
      expect(upstream.readyState).toBe(WebSocket.CLOSED);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          { hostname: '127.0.0.1', port: listener.port, headers: { host: lease.hostname } },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(200);
    } finally {
      client.terminate();
      await gateway.close();
      for (const socket of hmr.clients) socket.terminate();
      hmr.close();
      await new Promise<void>((resolve) => compiler.close(() => resolve()));
    }
  },
);

test('a compiler error reaches the viewer as a generic message and the log with its detail', async () => {
  const compiler = createServer((_request, response) => response.end('alive'));
  const hmr = new WebSocketServer({ server: compiler });
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (!address || typeof address === 'string') throw new Error('Missing compiler port');
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => ({
    id: 'runtime',
    port: address.port,
    preset: 'default',
    isAlive: () => true,
    upstreamToken: 'token',
    update: async () => {},
    stop: async () => {},
  }));
  await manager.publish({
    projectId: 'project',
    docId: 'deck',
    epoch: 'epoch',
    seq: 0,
    name: 'deck',
    content: '---\nslides: true\n---\n# Deck\n',
    assets: [],
  });
  const lease = await manager.open('project', 'deck', 'alice');
  const gateway = createPreviewGateway({ manager, parentOrigin: 'http://localhost' });
  await new Promise<void>((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const listener = gateway.server.address();
  if (!listener || typeof listener === 'string') throw new Error('Missing gateway port');
  const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
  const connected = once(hmr, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${listener.port}/`, 'vite-hmr', {
    headers: { host: lease.hostname, origin: `http://${lease.hostname}` },
  });
  client.on('error', () => {});
  try {
    await once(client, 'open');
    const [upstream] = (await connected) as [WebSocket];
    const received = once(client, 'message');
    upstream.send(
      JSON.stringify({
        type: 'error',
        err: { message: 'Failed to parse deck.md', stack: 'at compile (/private/deck.md:3:1)' },
      }),
    );
    const [data] = (await received) as [Buffer];
    expect(JSON.parse(data.toString())).toEqual({
      type: 'error',
      err: { message: 'Slide preview unavailable', stack: '', plugin: 'ok-slide-preview' },
    });
    expect(warn).toHaveBeenCalledWith(
      { event: 'cloud.slides.compile.failed', message: 'Failed to parse deck.md' },
      'Preview compiler reported an error',
    );
    for (const message of ['Failed to parse deck.md', 'Unknown layout on slide 2']) {
      const forwarded = once(client, 'message');
      upstream.send(JSON.stringify({ type: 'error', err: { message } }));
      await forwarded;
    }
    expect(
      warn.mock.calls
        .map(([fields]) => fields as { event?: string; message?: string })
        .filter((fields) => fields.event === 'cloud.slides.compile.failed')
        .map((fields) => fields.message),
    ).toEqual(['Failed to parse deck.md', 'Unknown layout on slide 2']);
  } finally {
    warn.mockRestore();
    client.terminate();
    await gateway.close();
    for (const socket of hmr.clients) socket.terminate();
    hmr.close();
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
});
