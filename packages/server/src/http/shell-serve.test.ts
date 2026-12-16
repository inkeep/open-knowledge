import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { assert, expect, test } from 'vitest';
import { closeTestHttpServer } from '../http-server.test-helper.ts';
import { createShellServeMiddleware } from './shell-serve.ts';

test('a page address answers with the app shell whatever extension its page carries, and a missing file elsewhere still answers 404', async ({
  onTestFinished,
  signal,
}) => {
  const scratch = resolve(import.meta.dirname, '../../tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(join(scratch, 'shell-serve-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'assets'));
  const shell = '<div id="root"></div>';
  fs.writeFileSync(join(root, 'index.html'), shell);
  fs.writeFileSync(join(root, 'assets', 'app.js'), 'window.app = 1;');
  const serve = createShellServeMiddleware(root);
  const server = createServer((req, res) => serve(req, res));
  onTestFinished(() => closeTestHttpServer(server));
  const listening = once(server, 'listening', { signal });
  server.listen({ port: 0, host: '127.0.0.1' });
  await listening;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No HTTP address');
  const get = (path: string, headers?: Record<string, string>) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, { signal, headers });

  for (const path of [
    '/test-workspace/test-brain/~/link-77bc5d78-page.md',
    '/test-workspace/test-brain/~/notes/deck.mdx',
    '/test-workspace/test-brain/~/notes/plain',
  ]) {
    const response = await get(path);
    expect(response.status, path).toBe(200);
    expect(await response.text(), path).toBe(shell);
  }
  const script = await get('/assets/app.js', { 'accept-encoding': 'gzip' });
  expect(await script.text()).toBe('window.app = 1;');
  expect(script.headers.get('vary') ?? '').not.toMatch(/accept-encoding/i);
  const etag = script.headers.get('etag');
  assert(etag);
  const revalidated = await get('/assets/app.js', {
    'accept-encoding': 'identity',
    'if-none-match': etag,
  });
  expect(revalidated.status).toBe(304);
  for (const path of [
    '/definitely-not-there.m4v',
    '/assets/missing.js',
    '/test-workspace/test-brain/missing.png',
  ]) {
    const response = await get(path);
    expect(response.status, path).toBe(404);
    expect(await response.text(), path).not.toContain('id="root"');
  }
});
