import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { cloudStateRoot } from './cloud-state-paths.ts';
import { checkTokenEndpointTrust, serveTokenEndpoint } from './cloud-token-endpoint.ts';
import {
  cloudTokenKeyPath,
  cloudTokenSocketPath,
  requestCloudTokenResult,
  serveCloudTokens,
} from './cloud-token-socket.ts';

const renameFaults = vi.hoisted(() => ({ code: '', remaining: 0 }));
vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (renameFaults.remaining > 0) {
        renameFaults.remaining -= 1;
        throw Object.assign(new Error(`${renameFaults.code}: rename`), { code: renameFaults.code });
      }
      fs.renameSync(...args);
    },
  };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  renameFaults.remaining = 0;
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

const RESOURCE = 'https://example.com/mcp';
const TOKEN = { token: 'at-1', expiresAt: 42 };

async function windowsApp(dir: string, claim = true) {
  const served = await serveTokenEndpoint(dir, cloudTokenSocketPath(dir, 'win32'), 'win32');
  if (claim) served.claim();
  return served;
}

function windowsClient(dir: string) {
  return checkTokenEndpointTrust(dir, cloudTokenSocketPath(dir, 'win32'), 'win32');
}

test('on Windows a reply the serving app sealed is trusted, and only by the request it answers', async () => {
  const dir = await home();
  const app = await windowsApp(dir);
  const client = windowsClient(dir);
  const request = client.ask({ resource: RESOURCE });
  expect(client.judge(app.seal(TOKEN, request))).toBe('trusted');
  const another = windowsClient(dir);
  another.ask({ resource: RESOURCE });
  expect(another.judge(app.seal(TOKEN, request))).toBe('permission-denied');
});

test('on Windows a reply without a valid proof is refused, as from an older app or another account', async () => {
  const dir = await home();
  await windowsApp(dir);
  const client = windowsClient(dir);
  client.ask({ resource: RESOURCE });
  expect(client.judge(TOKEN)).toBe('permission-denied');
  expect(client.judge({ ...TOKEN, proof: 'f'.repeat(64) })).toBe('permission-denied');
  expect(client.judge({ error: 'signed-out' })).toBe('permission-denied');
});

test('on Windows only the app that claimed the endpoint last can prove it', async () => {
  const dir = await home();
  const earlier = await windowsApp(dir);
  const client = windowsClient(dir);
  const request = client.ask({ resource: RESOURCE });
  const stale = earlier.seal(TOKEN, request);
  const unclaimed = await windowsApp(dir, false);
  expect(client.judge(unclaimed.seal(TOKEN, request))).toBe('permission-denied');
  expect(client.judge(stale)).toBe('trusted');
  await windowsApp(dir);
  expect(client.judge(stale)).toBe('permission-denied');
});

test.each(['EBUSY', 'EPERM', 'EACCES'])(
  'on Windows the app still publishes its key when replacing the earlier one fails for a moment with %s',
  async (code) => {
    const dir = await home();
    await windowsApp(dir);
    const app = await windowsApp(dir, false);
    Object.assign(renameFaults, { code, remaining: 2 });
    app.claim();
    const client = windowsClient(dir);
    expect(client.judge(app.seal(TOKEN, client.ask({ resource: RESOURCE })))).toBe('trusted');
  },
);

test('on Windows an app that never manages to replace the key reports the rename failure', async () => {
  const dir = await home();
  const app = await windowsApp(dir, false);
  Object.assign(renameFaults, { code: 'EBUSY', remaining: Number.POSITIVE_INFINITY });
  expect(() => app.claim()).toThrow(expect.objectContaining({ code: 'EBUSY' }));
});

test('on Windows a request that asks for no proof gets its reply unchanged, as an older CLI expects', async () => {
  const dir = await home();
  const app = await windowsApp(dir);
  expect(app.seal(TOKEN, { resource: RESOURCE })).toEqual(TOKEN);
});

function versionOneKeyPath(dir: string) {
  return join(cloudStateRoot(dir), 'run', 'cloud-token.key');
}

function versionOneProof(key: string, nonce: string) {
  return createHmac('sha256', key)
    .update(`openknowledge-cloud-token-proof/1\n${nonce}`)
    .digest('hex');
}

test('on Windows a client trusts an app of another version that proves itself in the version 1 format', async () => {
  const dir = await home();
  const key = 'Zq3-8xY_0aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567';
  await mkdir(dirname(versionOneKeyPath(dir)), { recursive: true });
  await writeFile(versionOneKeyPath(dir), key);
  const client = windowsClient(dir);
  const { proofNonce } = client.ask({ resource: RESOURCE }) as { proofNonce: string };
  expect(client.judge({ ...TOKEN, proof: versionOneProof(key, proofNonce) })).toBe('trusted');
});

test('on Windows the app answers a CLI of another version with a proof in the version 1 format', async () => {
  const dir = await home();
  const app = await windowsApp(dir);
  const key = await readFile(versionOneKeyPath(dir), 'utf8');
  const nonce = 'a1'.repeat(32);
  expect(app.seal(TOKEN, { resource: RESOURCE, proofNonce: nonce })).toEqual({
    ...TOKEN,
    proof: versionOneProof(key, nonce),
  });
});

test('on Windows a client refuses replies before any app has claimed the endpoint', async () => {
  const dir = await home();
  const app = await windowsApp(dir, false);
  const client = windowsClient(dir);
  expect(client.judge(app.seal(TOKEN, client.ask({ resource: RESOURCE })))).toBe(
    'permission-denied',
  );
});

test('on Windows a key that fails to read for another reason reports the app unavailable, not a failed proof', async () => {
  const dir = await home();
  const app = await windowsApp(dir);
  await rm(cloudTokenKeyPath(dir));
  await mkdir(cloudTokenKeyPath(dir));
  const client = windowsClient(dir);
  expect(client.judge(app.seal(TOKEN, client.ask({ resource: RESOURCE })))).toBe('unavailable');
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'on Windows a key this process may not read reports the app unavailable, not a blocked connection, since the request already reached the app',
  async () => {
    const dir = await home();
    const app = await windowsApp(dir);
    await chmod(cloudTokenKeyPath(dir), 0o000);
    const client = windowsClient(dir);
    expect(client.judge(app.seal(TOKEN, client.ask({ resource: RESOURCE })))).toBe('unavailable');
  },
);
