import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { publishRetireSecret } from './local-retire.ts';
import { sendServerDiagnostics } from './server-diagnostics-client.ts';

test('a recording change stays with the same edition across the asynchronous lock check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ok-recording-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await publishRetireSecret(dir);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ record: false }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  const lock = {
    hostname: hostname(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    worktreeRoot: dir,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
  };
  const publish = (channel?: string) =>
    writeFileSync(join(dir, 'server.lock'), JSON.stringify({ ...lock, channel }));
  const send = () => sendServerDiagnostics(dir, false, AbortSignal.timeout(5000), 'oss');
  publish('oss');
  expect(await send()).toBe('applied');
  const pending = send();
  publish('stable');
  expect(await pending).toBe('unavailable');
  publish();
  expect(await send()).toBe('unavailable');
  expect(requests).toEqual(['PUT /v1/local/server/diagnostics']);
});

test('an internal build reaches the brain servers that record its deployment owner', async () => {
  vi.resetModules();
  vi.doMock('../../core/src/constants/isolated-profile.ts', () => ({
    ISOLATED_PROFILE: {
      id: '0011223344556677',
      cloudOrigin: 'https://api.example.test',
      siteOrigin: 'https://site.example.test',
    },
  }));
  onTestFinished(() => {
    vi.doUnmock('../../core/src/constants/isolated-profile.ts');
    vi.resetModules();
  });
  const locks = await import('./process-lock.ts');
  const { sendServerDiagnostics: send } = await import('./server-diagnostics-client.ts');
  const dir = await mkdtemp(join(tmpdir(), 'ok-recording-internal-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await publishRetireSecret(dir);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ record: false }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  const handle = locks.acquireProcessLock({
    lockName: 'server',
    lockDir: dir,
    metadata: {
      port: address.port,
      url: `http://127.0.0.1:${address.port}`,
      worktreeRoot: dir,
    },
  });
  onTestFinished(() => handle.release());
  expect(locks.readProcessLock({ lockName: 'server', lockDir: dir })?.channel).toBe(
    'internal-0011223344556677',
  );

  expect(await send(dir, false, AbortSignal.timeout(5000), 'cloud')).toBe('applied');
  expect(requests).toEqual(['PUT /v1/local/server/diagnostics']);
});
