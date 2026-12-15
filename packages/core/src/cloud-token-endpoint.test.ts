import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  cloudTokenSocketPath,
  requestCloudTokenResult,
  serveCloudTokens,
} from './cloud-token-socket.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-ep-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const posix = test.skipIf(process.platform === 'win32');

posix('refuses a regular file at the endpoint without deleting it', async () => {
  const dir = await home();
  const path = cloudTokenSocketPath(dir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, 'foreign-file');
  await expect(serveCloudTokens(dir, async () => null)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe('foreign-file');
  expect(await requestCloudTokenResult(dir, 'https://example.com/mcp')).toEqual({
    kind: 'permission-denied',
  });
});

posix('refuses a symlinked endpoint parent without changing its target', async () => {
  const dir = await home();
  const path = cloudTokenSocketPath(dir);
  const foreign = join(dir, 'foreign');
  await mkdir(foreign, { mode: 0o755 });
  await mkdir(dirname(dirname(path)), { recursive: true, mode: 0o700 });
  await symlink(foreign, dirname(path));
  await expect(serveCloudTokens(dir, async () => null)).rejects.toThrow();
  expect((await lstat(foreign)).mode & 0o777).toBe(0o755);
});

posix('preserves a live listener and its inode rather than rebinding its name', async () => {
  const dir = await home();
  const first = await serveCloudTokens(dir, async () => ({ token: 'owner', expiresAt: 42 }));
  cleanups.push(() => new Promise((resolve) => first.close(resolve)));
  const path = cloudTokenSocketPath(dir);
  const before = await lstat(path);
  await expect(
    serveCloudTokens(dir, async () => null).then((second) => {
      cleanups.push(() => new Promise((resolve) => second.close(resolve)));
      return second;
    }),
  ).rejects.toThrow();
  expect((await lstat(path)).ino).toBe(before.ino);
  expect(await requestCloudTokenResult(dir, 'https://example.com/mcp')).toEqual({
    kind: 'token',
    token: 'owner',
    expiresAt: 42,
  });
});

posix(
  'refuses an exposed private directory rather than silently mutating permissions',
  async () => {
    const dir = await home();
    const path = cloudTokenSocketPath(dir);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o755);
    await expect(serveCloudTokens(dir, async () => null)).rejects.toThrow();
    expect((await lstat(dirname(path))).mode & 0o777).toBe(0o755);
  },
);

const LISTENER = `
  import { chmodSync } from 'node:fs';
  import { createServer } from 'node:net';
  process.umask(0o022);
  createServer().listen(process.argv[1], () => {
    if (process.argv[2] === 'restricted') chmodSync(process.argv[1], 0o600);
    process.stdout.write('ready');
  });
`;

async function listenInAnotherProcess(path: string, restricted: boolean) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', LISTENER, path, restricted ? 'restricted' : 'as-created'],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
  );
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  };
  cleanups.push(kill);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
    child.once('exit', () => reject(new Error('Socket fixture exited before readiness.')));
  });
  return { kill };
}

posix.each([
  ['after it restricted the socket to its owner', true, 0o600],
  ['before it restricted the socket to its owner', false, 0o755],
])(
  'replaces a verified stale owned socket left by a process killed %s',
  async (_when, restricted, leftMode) => {
    const dir = await home();
    const path = cloudTokenSocketPath(dir);
    const previous = await listenInAnotherProcess(path, restricted);
    await previous.kill();
    const left = await lstat(path);
    expect({ socket: left.isSocket(), mode: left.mode & 0o777 }).toEqual({
      socket: true,
      mode: leftMode,
    });
    const server = await serveCloudTokens(dir, async () => ({ token: 'new-owner', expiresAt: 42 }));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await requestCloudTokenResult(dir, 'https://example.com/mcp')).toEqual({
      kind: 'token',
      token: 'new-owner',
      expiresAt: 42,
    });
  },
);

posix('preserves a live listener that has not restricted its socket yet', async () => {
  const dir = await home();
  const path = cloudTokenSocketPath(dir);
  await listenInAnotherProcess(path, false);
  const before = await lstat(path);
  await expect(
    serveCloudTokens(dir, async () => null).then((second) => {
      cleanups.push(() => new Promise((resolve) => second.close(resolve)));
      return second;
    }),
  ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  const after = await lstat(path);
  expect({ ino: after.ino, mode: after.mode & 0o777 }).toEqual({ ino: before.ino, mode: 0o755 });
});
