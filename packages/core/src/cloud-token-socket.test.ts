import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  cloudTokenSocketPath,
  rejectCloudToken,
  requestCloudToken,
  requestCloudTokenResult,
  serveCloudTokens,
} from './cloud-token-socket.ts';

const RESOURCE = 'https://app.example.com/mcp';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ok-tok-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  if (process.platform !== 'win32')
    cleanups.push(() => rm(dirname(cloudTokenSocketPath(dir)), { recursive: true, force: true }));
  return dir;
}

async function serving(dir: string, answer: Parameters<typeof serveCloudTokens>[1]) {
  const server = await serveCloudTokens(dir, answer);
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
}

test('the app answers a request for its resource with the live token', async () => {
  const dir = await home();
  const asked: string[] = [];
  await serving(dir, async (resource) => {
    asked.push(resource);
    return { token: 'at-1', expiresAt: 42 };
  });
  expect(await requestCloudToken(dir, RESOURCE)).toEqual({ token: 'at-1', expiresAt: 42 });
  expect(asked).toEqual([RESOURCE]);
});

test('a token answer carries the account it was issued for, and an answer without one still parses', async () => {
  const dir = await home();
  await serving(dir, async () => ({
    kind: 'token',
    token: { token: 'at-1', expiresAt: 42, accountId: 'account-a' },
  }));
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({
    kind: 'token',
    token: 'at-1',
    expiresAt: 42,
    accountId: 'account-a',
  });
  const older = await home();
  await serving(older, async () => ({ token: 'at-2', expiresAt: 43 }));
  expect(await requestCloudTokenResult(older, RESOURCE)).toEqual({
    kind: 'token',
    token: 'at-2',
    expiresAt: 43,
  });
});

test('a signed-out or failing app, or no app at all, yields no token', async () => {
  const signedOut = await home();
  await serving(signedOut, async () => null);
  expect(await requestCloudToken(signedOut, RESOURCE)).toBeUndefined();
  const failing = await home();
  await serving(failing, async () => {
    throw new Error('boom');
  });
  expect(await requestCloudToken(failing, RESOURCE)).toBeUndefined();
  expect(await requestCloudToken(await home(), RESOURCE, 500)).toBeUndefined();
});

test('a malformed request gets no token', async () => {
  const dir = await home();
  await serving(dir, async () => ({ token: 'at-1', expiresAt: 42 }));
  const reply = await new Promise<string>((resolve) => {
    const socket = connect(cloudTokenSocketPath(dir));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('end', () => resolve(text));
    socket.write('not json\n');
  });
  expect(JSON.parse(reply)).toEqual({ error: 'bad-request' });
});

test('a peer that reads its reply but never closes is cut off after a short grace', async () => {
  const dir = await home();
  const server = await serveCloudTokens(dir, async () => ({ token: 'at-1', expiresAt: 42 }), {
    timeoutMs: 200,
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const socket = connect({ path: cloudTokenSocketPath(dir), allowHalfOpen: true });
  cleanups.push(async () => socket.destroy());
  const replied = new Promise<string>((resolve) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.once('end', () => resolve(text));
  });
  socket.write(`${JSON.stringify({ resource: RESOURCE })}\n`);
  expect(JSON.parse(await replied)).toMatchObject({ token: 'at-1' });
  const open = () =>
    new Promise<number>((resolve, reject) =>
      server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
    );
  expect(await open()).toBe(1);
  await expect.poll(open, { timeout: 2000, interval: 50 }).toBe(0);
});

test.skipIf(process.platform === 'win32')('only the owner can reach the socket', async () => {
  const dir = await home();
  await serving(dir, async () => null);
  const path = cloudTokenSocketPath(dir);
  expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

test('Windows uses a per-user named pipe', () => {
  const a = cloudTokenSocketPath('C:\\Users\\a', 'win32');
  expect(a).toMatch(/^\\\\\.\\pipe\\openknowledge-cloud-token-[0-9a-f]{16}$/);
  expect(cloudTokenSocketPath('C:\\Users\\b', 'win32')).not.toBe(a);
});

test('the socket lives under the home config dir when its path fits the socket limit', () => {
  const suffix = '/.openknowledge/run/cloud-token.sock';
  const fits = `/${'a'.repeat(103 - suffix.length - 1)}`;
  expect(cloudTokenSocketPath(fits, 'linux')).toBe(`${fits}${suffix}`);
  expect(Buffer.byteLength(cloudTokenSocketPath(fits, 'linux'))).toBe(103);
  expect(cloudTokenSocketPath(`${fits}b`, 'darwin').startsWith(`${fits}b`)).toBe(false);
});

test('a home too long for a socket path falls back to a per-home dir that fits the limit', () => {
  const longHome = `/Users/${'a'.repeat(4096)}`;
  const path = cloudTokenSocketPath(longHome, 'darwin');
  expect(path).toMatch(/^\/tmp\/openknowledge-[0-9a-f]{16}\/cloud-token\.sock$/);
  expect(Buffer.byteLength(path)).toBeLessThanOrEqual(103);
  expect(cloudTokenSocketPath(`${longHome}b`, 'darwin')).not.toBe(path);
});

test('the app and a client resolve one fallback path whatever runtime or temp dir each has', () => {
  const longHome = `/home/${'a'.repeat(80)}`;
  vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1000');
  vi.stubEnv('TMPDIR', '/var/tmp/app');
  const app = cloudTokenSocketPath(longHome, 'linux');
  vi.stubEnv('XDG_RUNTIME_DIR', '');
  vi.stubEnv('TMPDIR', '/var/tmp/cli');
  expect(cloudTokenSocketPath(longHome, 'linux')).toBe(app);
});

async function longHome(): Promise<string> {
  const base = await home();
  const dir = join(base, 'h'.repeat(Math.max(1, 110 - base.length)));
  await mkdir(dir);
  cleanups.push(() => rm(dirname(cloudTokenSocketPath(dir)), { recursive: true, force: true }));
  expect(cloudTokenSocketPath(dir).startsWith(dir)).toBe(false);
  return dir;
}

test.skipIf(process.platform === 'win32')(
  'a home whose socket path is too long still reaches the app',
  async () => {
    const dir = await longHome();
    await serving(dir, async () => ({ token: 'at-2', expiresAt: 7 }));
    expect(await requestCloudToken(dir, RESOURCE)).toEqual({ token: 'at-2', expiresAt: 7 });
  },
);

test.skipIf(process.platform === 'win32')(
  'the app refuses a socket dir that is a file, a link or owned by another user',
  async () => {
    const file = await longHome();
    await writeFile(dirname(cloudTokenSocketPath(file)), 'planted');
    await expect(serveCloudTokens(file, async () => null)).rejects.toThrow();

    const linked = await longHome();
    const target = await home();
    await symlink(target, dirname(cloudTokenSocketPath(linked)));
    await expect(serveCloudTokens(linked, async () => null)).rejects.toThrow(
      dirname(cloudTokenSocketPath(linked)),
    );
    expect(await readdir(target)).toEqual([]);

    const foreign = await longHome();
    await mkdir(dirname(cloudTokenSocketPath(foreign)), { mode: 0o700 });
    vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    await expect(serveCloudTokens(foreign, async () => null)).rejects.toThrow(
      dirname(cloudTokenSocketPath(foreign)),
    );
  },
);

test.skipIf(process.platform === 'win32')(
  'the app tightens a socket dir it owns before serving from it',
  async () => {
    const dir = await longHome();
    const socketDir = dirname(cloudTokenSocketPath(dir));
    await mkdir(socketDir);
    await chmod(socketDir, 0o777);
    await serving(dir, async () => ({ token: 'at-3', expiresAt: 9 }));
    expect((await stat(socketDir)).mode & 0o777).toBe(0o700);
    expect(await requestCloudToken(dir, RESOURCE)).toEqual({ token: 'at-3', expiresAt: 9 });
  },
);

test.skipIf(process.platform === 'win32')(
  'a socket dir others can reach is never asked for a token',
  async () => {
    for (const mode of [0o777, 0o770, 0o750, 0o705]) {
      const dir = await home();
      const asked: string[] = [];
      await serving(dir, async (resource) => {
        asked.push(resource);
        return { token: 'at-1', expiresAt: 42 };
      });
      await chmod(dirname(cloudTokenSocketPath(dir)), mode);
      expect(await requestCloudToken(dir, RESOURCE, 500), mode.toString(8)).toBeUndefined();
      expect(asked, mode.toString(8)).toEqual([]);
    }
  },
);

test('retains broker sign-out, outage, timeout and malformed-response distinctions', async () => {
  const signedOut = await home();
  await serving(signedOut, async () => null);
  expect(await requestCloudTokenResult(signedOut, RESOURCE)).toEqual({ kind: 'signed-out' });
  const unavailable = await home();
  await serving(unavailable, async () => {
    throw new Error('issuer unavailable');
  });
  expect(await requestCloudTokenResult(unavailable, RESOURCE)).toEqual({ kind: 'unavailable' });
  expect(await requestCloudTokenResult(await home(), RESOURCE)).toEqual({ kind: 'no-app' });
  const delayed = await home();
  await serving(delayed, async () => new Promise(() => {}));
  expect(await requestCloudTokenResult(delayed, RESOURCE, { timeoutMs: 5 })).toEqual({
    kind: 'timeout',
  });
  const malformed = await home();
  await serving(malformed, async () => ({ token: '', expiresAt: 100 }));
  expect(await requestCloudTokenResult(malformed, RESOURCE)).toEqual({ kind: 'unavailable' });
});

test('notifies the owner about the exact rejected token without requesting another token', async () => {
  const dir = await home();
  const answer = vi.fn(async () => null);
  const reject = vi.fn();
  const server = await serveCloudTokens(dir, answer, { reject });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await rejectCloudToken(dir, RESOURCE, 'rejected-token')).toBe(true);
  expect(reject).toHaveBeenCalledWith(RESOURCE, 'rejected-token');
  expect(answer).not.toHaveBeenCalled();
});

test.skipIf(process.platform === 'win32')('does not replace a live broker socket', async () => {
  const dir = await home();
  await serving(dir, async () => ({ token: 'owner', expiresAt: 100 }));
  await expect(serveCloudTokens(dir, async () => null)).rejects.toThrow('already in use');
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({
    kind: 'token',
    token: 'owner',
    expiresAt: 100,
  });
});

function callHolds() {
  let live = 0;
  let taken = 0;
  return {
    admitCall: () => {
      live += 1;
      taken += 1;
      return () => {
        live -= 1;
      };
    },
    live: () => live,
    taken: () => taken,
  };
}

async function servingCalls(dir: string, holds: ReturnType<typeof callHolds>) {
  const answered = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const heldAtEffect: number[] = [];
  const effect = async <T>(value: T): Promise<T> => {
    heldAtEffect.push(holds.live());
    entered.resolve();
    await answered.promise;
    return value;
  };
  const server = await serveCloudTokens(dir, () => effect({ token: 'at-1', expiresAt: 42 }), {
    update: () =>
      effect({ current: '1.0.0', available: null, action: 'up-to-date', channel: 'stable' }),
    agentUploadFolders: () => effect({ synced: [dir], uploads: dir }),
    reject: () => {
      heldAtEffect.push(holds.live());
    },
    admitCall: holds.admitCall,
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  cleanups.push(async () => answered.resolve());
  return { heldAtEffect, entered: entered.promise, answer: () => answered.resolve() };
}

function ask(dir: string, request: unknown) {
  const socket = connect({ path: cloudTokenSocketPath(dir), allowHalfOpen: true });
  cleanups.push(async () => socket.destroy());
  const reply = new Promise<string>((resolve) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('end', () => resolve(text));
  });
  socket.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`);
  return { socket, reply };
}

test.each([
  {
    call: 'a token request',
    request: { resource: RESOURCE },
    reply: () => ({ token: 'at-1', expiresAt: 42 }),
  },
  {
    call: 'an update check',
    request: { update: { install: false } },
    reply: () => ({
      update: { current: '1.0.0', available: null, action: 'up-to-date', channel: 'stable' },
    }),
  },
  {
    call: 'an upload folders request',
    request: { agentUploadFolders: { resource: RESOURCE } },
    reply: (dir: string) => ({ agentUploadFolders: { synced: [dir], uploads: dir } }),
  },
])(
  '$call holds the process from before its effect until its answer is written',
  async ({ request, reply }) => {
    const dir = await home();
    const holds = callHolds();
    const calls = await servingCalls(dir, holds);
    const asked = ask(dir, request);
    await calls.entered;
    expect(calls.heldAtEffect).toEqual([1]);
    expect(holds.live()).toBe(1);
    calls.answer();
    expect(JSON.parse(await asked.reply)).toEqual(reply(dir));
    await expect.poll(holds.live, { timeout: 2000, interval: 10 }).toBe(0);
    expect(holds.taken()).toBe(1);
  },
);

test('a rejected token report holds the process while the owner hears of it', async () => {
  const dir = await home();
  const holds = callHolds();
  const calls = await servingCalls(dir, holds);
  const asked = ask(dir, { resource: RESOURCE, action: 'reject', token: 'rejected-token' });
  expect(JSON.parse(await asked.reply)).toEqual({ ok: true });
  expect(calls.heldAtEffect).toEqual([1]);
  await expect.poll(holds.live, { timeout: 2000, interval: 10 }).toBe(0);
  expect(holds.taken()).toBe(1);
});

test('a caller that hangs up mid-call lets go of its hold while the call still runs', async () => {
  const dir = await home();
  const holds = callHolds();
  const calls = await servingCalls(dir, holds);
  const asked = ask(dir, { resource: RESOURCE });
  await calls.entered;
  expect(holds.live()).toBe(1);
  asked.socket.destroy();
  await expect.poll(holds.live, { timeout: 2000, interval: 10 }).toBe(0);
  expect(holds.taken()).toBe(1);
});

test('a call whose answer cannot be written lets go of its hold as lost, not answered', async () => {
  const dir = await home();
  const outcomes: string[] = [];
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const server = await serveCloudTokens(
    dir,
    async () => {
      entered.resolve();
      await finish.promise;
      return { token: 'at-1', expiresAt: 42 };
    },
    {
      admitCall: () => (outcome) => {
        outcomes.push(outcome);
      },
    },
  );
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  cleanups.push(async () => finish.resolve());
  const served: Socket[] = [];
  server.on('connection', (socket: Socket) => served.push(socket));
  ask(dir, { resource: RESOURCE });
  await entered.promise;
  served[0]?.end();
  finish.resolve();
  await expect.poll(() => outcomes, { timeout: 2000, interval: 10 }).toHaveLength(1);
  expect(outcomes).toEqual(['lost']);
});

test('a request refused as malformed holds nothing', async () => {
  const dir = await home();
  const holds = callHolds();
  const calls = await servingCalls(dir, holds);
  for (const request of [
    'not json',
    {},
    { resource: '' },
    { resource: RESOURCE, action: 'renew' },
    { resource: RESOURCE, action: 'reject' },
    { agentUploadFolders: { resource: '' } },
  ]) {
    const asked = ask(dir, request);
    expect(JSON.parse(await asked.reply), JSON.stringify(request)).toEqual({
      error: 'bad-request',
    });
  }
  expect(holds.taken()).toBe(0);
  expect(calls.heldAtEffect).toEqual([]);
  calls.answer();
  expect(JSON.parse(await ask(dir, { resource: RESOURCE }).reply)).toMatchObject({
    token: 'at-1',
  });
  expect(holds.taken()).toBe(1);
});
