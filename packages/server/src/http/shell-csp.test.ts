import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { closeTestHttpServer } from '../http-server.test-helper.ts';
import { createShellServeMiddleware } from './shell-serve.ts';

const SHELL_POLICY =
  "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' vscode-webview: vscode-file://vscode-app";

test('the shell, its fallbacks and the preview frame each carry their page policy and assets carry none', async ({
  onTestFinished,
  signal,
}) => {
  const scratch = resolve(import.meta.dirname, '../../tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(join(scratch, 'shell-csp-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'assets'));
  const shell = '<script src="./assets/app-prepaint-abc.js"></script>';
  fs.writeFileSync(join(root, 'index.html'), shell);
  fs.writeFileSync(join(root, 'uninstall.html'), '<p>uninstall</p>');
  fs.writeFileSync(join(root, 'assets', 'preview-frame.html'), '<script>window.p = 1;</script>');
  fs.writeFileSync(join(root, 'assets', 'app-prepaint-abc.js'), 'window.painted = 1;');
  const serve = createShellServeMiddleware(root);
  const server = createServer((req, res) => serve(req, res));
  onTestFinished(() => closeTestHttpServer(server));
  const listening = once(server, 'listening', { signal });
  server.listen({ port: 0, host: '127.0.0.1' });
  await listening;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No HTTP address');
  const get = (path: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { signal });

  for (const path of ['/', '/index.html', '/nested/fallback', '/uninstall.html']) {
    const response = await get(path);
    expect(response.status, path).toBe(200);
    expect(response.headers.get('content-security-policy'), path).toBe(SHELL_POLICY);
  }
  expect(await (await get('/nested/fallback')).text()).toBe(shell);
  const frame = await get('/assets/preview-frame.html');
  expect(frame.headers.get('content-security-policy')).toBe(
    "sandbox allow-scripts; frame-ancestors 'self'",
  );
  const script = await get('/assets/app-prepaint-abc.js');
  expect(script.status).toBe(200);
  expect(script.headers.get('content-security-policy')).toBeNull();
});
