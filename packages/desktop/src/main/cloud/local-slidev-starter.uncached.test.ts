import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtempDisposable, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { SlidePreviewSource } from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, test } from 'vitest';
import { WebSocket } from 'ws';
import { createPreviewGateway } from '../slides-preview/gateway.ts';
import { PreviewManager } from '../slides-preview/manager.ts';
import {
  ADMITTED_PREVIEW_PATHS,
  REFUSED_PREVIEW_PATHS,
} from '../slides-preview/preview-paths.test-helper.ts';
import { LocalSlidesRuntime } from './local-deck.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';
import { workspaceSlidevToolchain } from './slidev-toolchain.test-helper.ts';

test('the shipped native compiler admits only gateway transport and updates compiled slides', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-slidev-'));
  onTestFinished(() => scratch.remove());
  const profile = join(scratch.path, 'profile');
  const alias = join(scratch.path, 'alias');
  await mkdir(join(profile, 'slides'), { recursive: true });
  await symlink(profile, alias, 'junction');
  const source: SlidePreviewSource = {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    seq: 0,
    name: storedDocumentPath('deck.md'),
    content: '---\nslides: true\ntheme: default\n---\n# Native before\n',
    assets: [],
  };
  const starter = createLocalSlidevStarter({
    toolchain: workspaceSlidevToolchain(),
    isPackaged: false,
    nodeExecutable: process.execPath,
  });
  let runtime: LocalSlidesRuntime | undefined;
  let entry = '';
  let ownedPid: number | undefined;
  const manager = new PreviewManager(
    'preview.localhost',
    Date.now,
    30_000,
    2,
    async (deck) =>
      (runtime = await LocalSlidesRuntime.start(
        deck,
        (path, ...args) => {
          entry = path;
          return starter(path, ...args).then((started) => {
            ownedPid = started.process.pid;
            return started;
          });
        },
        join(alias, 'slides'),
      )),
  );
  const gateway = createPreviewGateway({
    manager,
    parentOrigin: 'http://localhost',
  });
  const read = (
    port: number,
    path: string,
    host?: string,
    method = 'GET',
    headers: Record<string, string> = {},
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers: { ...headers, ...(host ? { host } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.setTimeout(10_000, () => req.destroy(new Error('Native compiler request timed out')));
      req.on('error', reject);
      req.end();
    });
  const sockets: WebSocket[] = [];
  try {
    const listening = once(gateway.server, 'listening');
    gateway.server.listen(0, '127.0.0.1');
    await listening;
    const address = gateway.server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing gateway listener address');
    const { port } = address;
    await manager.publish(source);
    const lease = await manager.open(source.projectId, source.docId, 'fixture');
    if (!runtime) throw new Error('Native compiler did not start');
    if (process.platform === 'darwin') {
      if (ownedPid === undefined) throw new Error('Missing owned compiler PID');
      const listeners = await promisify(execFile)('lsof', [
        '-nP',
        '-a',
        '-p',
        String(ownedPid),
        '-iTCP',
        '-sTCP:LISTEN',
        '-Fn',
      ]);
      expect(listeners.stdout.split('\n').filter((line) => line.startsWith('n'))).toEqual([
        `n127.0.0.1:${runtime.port}`,
      ]);
    }
    for (const path of ['/', '/deck.md?raw', '/package.json', '/__slidev/slides/1.json'])
      expect(await read(runtime.port, path)).toEqual({ status: 401, body: '' });
    expect((await read(runtime.port, '/__slidev/slides/1.json', undefined, 'POST')).status).toBe(
      401,
    );
    for (const path of ['/deck.md?raw', '/__slidev/slides/1.json', '/%5f%5fslidev/slides/1.json'])
      expect((await read(port, path, lease.hostname)).status).toBe(404);
    expect(
      await read(runtime.port, '/', undefined, 'GET', {
        'openknowledge-slidev-compiler': '0'.repeat(64),
      }),
    ).toEqual({ status: 401, body: '' });
    expect(
      (
        await read(runtime.port, '/', undefined, 'GET', {
          'openknowledge-slidev-compiler': runtime.upstreamToken,
        })
      ).status,
    ).toBe(200);
    for (const path of REFUSED_PREVIEW_PATHS)
      expect(
        (
          await read(runtime.port, path, undefined, 'GET', {
            'openknowledge-slidev-compiler': runtime.upstreamToken,
          })
        ).status,
        path,
      ).toBe(404);
    const stylesheets: { path: string; status: number; unocss: boolean }[] = [];
    for (const path of ADMITTED_PREVIEW_PATHS) {
      const { status, body } = await read(runtime.port, path, undefined, 'GET', {
        'openknowledge-slidev-compiler': runtime.upstreamToken,
      });
      stylesheets.push({ path, status, unocss: body.includes('__uno_hash_') });
    }
    expect(stylesheets).toEqual(
      ADMITTED_PREVIEW_PATHS.map((path) => ({ path, status: 200, unocss: true })),
    );
    expect(
      (
        await read(runtime.port, '/__slidev/slides/1.json', undefined, 'POST', {
          'openknowledge-slidev-compiler': runtime.upstreamToken,
        })
      ).status,
    ).toBe(405);
    const client = await read(port, '/@vite/client', lease.hostname);
    expect(client.status).toBe(200);
    expect(client.body).not.toContain(runtime.upstreamToken);
    const token = /const wsToken = ["']([^"']+)/.exec(client.body)?.[1];
    expect(token).toBeTruthy();
    const connect = async (
      p: number,
      host: string,
      origin?: string,
      path = `/?token=${token}`,
      protocols: string | string[] = 'vite-hmr',
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${p}${path}`, protocols, {
        headers: { host, ...(origin ? { origin } : {}) },
      });
      sockets.push(socket);
      return new Promise<boolean>((resolve) => {
        socket.once('open', () => resolve(true));
        socket.once('error', () => resolve(false));
      });
    };
    expect(await connect(runtime.port, `localhost:${runtime.port}`, 'http://localhost')).toBe(
      false,
    );
    expect(await connect(port, lease.hostname, 'https://untrusted.example.test')).toBe(false);
    expect(await connect(port, lease.hostname)).toBe(false);
    expect(await connect(port, 'unknown.preview.localhost', `http://${lease.hostname}`)).toBe(
      false,
    );
    expect(await connect(port, lease.hostname, `http://${lease.hostname}`, '/control')).toBe(false);
    expect(
      await connect(
        port,
        lease.hostname,
        `http://${lease.hostname}`,
        `/?token=${token}&extra=true`,
      ),
    ).toBe(false);
    expect(
      await connect(port, lease.hostname, `http://${lease.hostname}`, undefined, [
        'vite-hmr',
        'other',
      ]),
    ).toBe(false);
    expect(await connect(port, lease.hostname, `http://${lease.hostname}`)).toBe(true);
    const socket = sockets.at(-1);
    if (!socket) throw new Error('Missing live-update socket');
    const compiled = async () => {
      const module = await read(port, '/@slidev/slides/1/md', lease.hostname);
      expect(module.status).toBe(200);
      const path = /export \* from "([^"]+)"/.exec(module.body)?.[1];
      if (!path) throw new Error('Missing compiled slide import');
      expect(path.split('?')[0]).toBe('/deck.md__slidev_1.md');
      const slide = await read(port, path, lease.hostname);
      expect(slide.status).toBe(200);
      return slide.body;
    };
    expect(await compiled()).toContain('Native before');
    const update = new Promise<void>((resolve) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (
          message.type === 'update' &&
          message.updates.some((value: { path: string }) => value.path.includes('__slidev_1.md'))
        )
          resolve();
      });
    });
    await manager.publish({
      ...source,
      seq: 1,
      content: source.content.replace('Native before', 'Native after'),
    });
    await update;
    expect(await compiled()).toContain('Native after');
    const invalidFrameClosed = new Promise<void>((resolve) =>
      socket.once('close', () => resolve()),
    );
    socket.send(JSON.stringify({ type: 'ping', extra: true }));
    await invalidFrameClosed;
    await manager.release(lease.id, source.projectId, 'fixture');
    expect((await read(port, '/', lease.hostname)).status).toBe(401);
    expect(runtime.isAlive()).toBe(false);
    await expect(access(entry)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    for (const socket of sockets) socket.terminate();
    await gateway.close();
  }
});
