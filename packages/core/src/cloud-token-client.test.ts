import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  readCloudSignInFile,
  requestAgentUploadFolders,
  requestAppUpdate,
  requestCloudTokenResult,
  unsafeSignInSocketMessage,
} from './cloud-token-client.ts';
import { serveCloudTokens } from './cloud-token-socket.ts';

const refusedConnect = vi.hoisted(() => ({ code: undefined as string | undefined }));
const refusedRead = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const guarded =
    <T extends (...args: never[]) => unknown>(original: T) =>
    (...args: Parameters<T>) => {
      if (refusedRead.code !== undefined)
        throw Object.assign(new Error(`lstat ${refusedRead.code}`), { code: refusedRead.code });
      return original(...args);
    };
  return {
    ...actual,
    lstatSync: guarded(actual.lstatSync),
    realpathSync: guarded(actual.realpathSync),
  };
});
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>) => {
      const code = refusedConnect.code;
      if (code === undefined) return actual.connect(...args);
      const socket = Object.assign(new EventEmitter(), {
        write: () => true,
        destroy: () => undefined,
        setEncoding: () => undefined,
      }) as unknown as Socket;
      setImmediate(() =>
        socket.emit('error', Object.assign(new Error(`connect ${code}`), { code })),
      );
      return socket;
    },
  };
});

const RESOURCE = 'https://app.example.com/mcp';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  refusedConnect.code = undefined;
  refusedRead.code = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-t-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('typed client receives only the account access token and expiry from the real socket', async () => {
  const dir = await home();
  const token = { token: 'synthetic-access', expiresAt: Date.now() + 600_000 };
  const server = await serveCloudTokens(dir, async () => ({
    ...token,
    refreshToken: 'synthetic-refresh-MUST-NOT-CROSS',
    projectToken: 'synthetic-project-MUST-NOT-CROSS',
  }));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'token', ...token });
});

test('signed-out and no-app are distinct at the typed real IPC boundary', async () => {
  const dir = await home();
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'no-app' });
  const server = await serveCloudTokens(dir, async () => null);
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'signed-out' });
});

for (const kind of [
  'signed-out',
  'renewal-failed',
  'timeout',
  'unavailable',
  'bad-request',
] as const) {
  test(`preserves the provider's ${kind} outcome over a real socket`, async () => {
    const dir = await home();
    const server = await serveCloudTokens(dir, async () => ({ kind }));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind });
  });
}

test('the app answers an update request with its updater report over the real socket', async () => {
  const dir = await home();
  const asked: boolean[] = [];
  const report = {
    current: '0.81.4',
    available: '0.82.0',
    action: 'installing' as const,
    channel: 'cloud',
  };
  const server = await serveCloudTokens(dir, async () => null, {
    update: async (install) => {
      asked.push(install);
      return report;
    },
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAppUpdate(dir, true)).toEqual({ kind: 'update', report });
  expect(await requestAppUpdate(dir, false)).toEqual({ kind: 'update', report });
  expect(asked).toEqual([true, false]);
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'signed-out' });
});

test('an app without update support refuses an update request as bad-request, and no app is no-app', async () => {
  const dir = await home();
  expect(await requestAppUpdate(dir, false)).toEqual({ kind: 'no-app' });
  const server = await serveCloudTokens(dir, async () => ({ token: 't', expiresAt: 1 }));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAppUpdate(dir, false)).toEqual({ kind: 'bad-request' });
});

test('a process that is ending refuses an update as ending, while token and folder lookups read it as no app', async () => {
  const dir = await home();
  let updated = 0;
  const server = await serveCloudTokens(dir, async () => ({ token: 't', expiresAt: 1 }), {
    update: async () => {
      updated++;
      return { current: '1.0.0', available: null, action: 'up-to-date', channel: 'cloud' };
    },
    agentUploadFolders: async () => ({ synced: [], uploads: '/u' }),
    admitCall: () => 'ending',
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAppUpdate(dir, true)).toEqual({ kind: 'ending' });
  expect(updated).toBe(0);
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'no-app' });
  expect(await requestAgentUploadFolders(dir, RESOURCE)).toEqual({ kind: 'no-app' });
});

const BRAIN = 'https://app.example.com/projects/11111111-1111-4111-8111-111111111111';

const UPLOADS = '/Users/me/.openknowledge-cloud/uploads';

test("the background process answers a brain's synced folders and the uploads folder without handing out a token", async () => {
  const dir = await home();
  const asked: string[] = [];
  const answer = async () => ({ token: 'project-token-MUST-NOT-CROSS', expiresAt: 1 });
  const server = await serveCloudTokens(dir, answer, {
    agentUploadFolders: async (resource) => {
      asked.push(resource);
      return { synced: ['/Users/me/kb'], uploads: UPLOADS };
    },
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const result = await requestAgentUploadFolders(dir, BRAIN);
  expect(result).toEqual({ kind: 'folders', synced: ['/Users/me/kb'], uploads: UPLOADS });
  expect(JSON.stringify(result)).not.toContain('project-token');
  expect(asked).toEqual([BRAIN]);
});

test('a project with no synced folder still answers the uploads folder, and a relative folder is not read as an allowed folder', async () => {
  const none = await home();
  const empty = await serveCloudTokens(none, async () => null, {
    agentUploadFolders: async () => ({ synced: [], uploads: UPLOADS }),
  });
  cleanups.push(() => new Promise((resolve) => empty.close(resolve)));
  expect(await requestAgentUploadFolders(none, BRAIN)).toEqual({
    kind: 'folders',
    synced: [],
    uploads: UPLOADS,
  });
  for (const folders of [
    { synced: ['/Users/me/kb', 'Downloads'], uploads: UPLOADS },
    { synced: ['/Users/me/kb'], uploads: 'uploads' },
  ]) {
    const relative = await home();
    const server = await serveCloudTokens(relative, async () => null, {
      agentUploadFolders: async () => folders,
    });
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    expect(await requestAgentUploadFolders(relative, BRAIN)).toEqual({ kind: 'unavailable' });
  }
});

test('an app without the agent upload folders query refuses it as bad-request, and no app is no-app', async () => {
  const dir = await home();
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind: 'no-app' });
  const answer = async () => ({ token: 'project-token', expiresAt: 1 });
  const server = await serveCloudTokens(dir, answer);
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind: 'bad-request' });
});

test('a folder list that fills the reply frame exactly is sent whole, and one folder more answers too-long', async () => {
  const folders = Array.from(
    { length: 33 },
    (_, index) => `/${String(index).padStart(3, '0')}${'f'.repeat(116)}`,
  );
  const fitting = { synced: folders.slice(0, 32), uploads: `/${'u'.repeat(110)}` };
  expect(folders.every((folder) => folder.length === 120)).toBe(true);
  expect(Buffer.byteLength(`${JSON.stringify({ agentUploadFolders: fitting })}\n`)).toBe(4096);
  let answer = fitting;
  const dir = await home();
  const server = await serveCloudTokens(dir, async () => null, {
    agentUploadFolders: async () => answer,
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind: 'folders', ...fitting });
  answer = { ...fitting, synced: folders };
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind: 'too-long' });
});

test('a failing folder lookup answers unavailable rather than an empty list', async () => {
  const dir = await home();
  const server = await serveCloudTokens(dir, async () => null, {
    agentUploadFolders: async () => {
      throw new Error('state unreadable');
    },
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind: 'unavailable' });
});

test.each([
  ['closes the connection before it replies', 'unavailable', (socket: Socket) => socket.end()],
  [
    'closes the connection partway through a reply',
    'invalid-response',
    (socket: Socket) => socket.end('{"agentUploadFolders":{"synced":['),
  ],
] as const)('a background process that %s answers %s', async (_, kind, close) => {
  const dir = await home();
  const connections = new Set<Socket>();
  const server = await serveCloudTokens(dir, async () => null, {
    timeoutMs: 1_000,
    agentUploadFolders: () => {
      for (const socket of connections) close(socket);
      return new Promise(() => {});
    },
  });
  server.on('connection', (socket) => connections.add(socket));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestAgentUploadFolders(dir, BRAIN)).toEqual({ kind });
});

test.skipIf(process.platform === 'win32').each(['EPERM', 'EACCES'])(
  'a connect refused with %s is a blocked connection, not an unsafe endpoint',
  async (code) => {
    const dir = await home();
    const server = await serveCloudTokens(dir, async () => ({
      token: 'synthetic-access',
      expiresAt: Date.now() + 600_000,
    }));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    refusedConnect.code = code;
    expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'blocked' });
  },
);

test.skipIf(process.platform === 'win32')(
  'a sandbox that refuses reading the sign-in folder is a blocked connection, not an unsafe endpoint',
  async () => {
    const dir = await home();
    const server = await serveCloudTokens(dir, async () => ({
      token: 'synthetic-access',
      expiresAt: Date.now() + 600_000,
    }));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    refusedRead.code = 'EPERM';
    expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'blocked' });
  },
);

async function signInFile(dir: string, body: unknown, mode = 0o600) {
  const path = join(dir, 'sign-in.json');
  await writeFile(path, JSON.stringify(body), { mode });
  await chmod(path, mode);
  return path;
}

test.skipIf(process.platform === 'win32')(
  'an agent chat reads its sign-in file without reaching the app socket',
  async () => {
    const dir = await home();
    const server = await serveCloudTokens(dir, async () => ({
      token: 'from-socket',
      expiresAt: Date.now() + 600_000,
    }));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const token = { token: 'synthetic-access', expiresAt: Date.now() + 600_000 };
    const path = await signInFile(dir, { resource: RESOURCE, ...token });
    expect(
      await requestCloudTokenResult(dir, RESOURCE, { env: { [CLOUD_SIGN_IN_FILE_ENV]: path } }),
    ).toEqual({ kind: 'token', ...token });
  },
);

test.skipIf(process.platform === 'win32').each([
  ['readable by others', { resource: RESOURCE }, 0o644],
  ['for another Cloud server', { resource: 'https://other.example.com/mcp' }, 0o600],
  ['expired', { resource: RESOURCE, expiresAt: 1 }, 0o600],
] as const)(
  'a sign-in file %s is ignored and the socket is asked instead',
  async (_, body, mode) => {
    const dir = await home();
    const path = await signInFile(
      dir,
      { token: 'from-file', expiresAt: Date.now() + 600_000, ...body },
      mode,
    );
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    expect(
      await requestCloudTokenResult(dir, RESOURCE, { env: { [CLOUD_SIGN_IN_FILE_ENV]: path } }),
    ).toEqual({ kind: 'no-app' });
  },
);

test.skipIf(process.platform === 'win32').each([
  [
    'a link to a private file',
    async (dir: string) => {
      const target = await signInFile(dir, {
        resource: RESOURCE,
        token: 'linked',
        expiresAt: Date.now() + 600_000,
      });
      const path = join(dir, 'link.json');
      await symlink(target, path);
      return path;
    },
  ],
  [
    'a folder',
    async (dir: string) => {
      const path = join(dir, 'folder.json');
      await mkdir(path, { mode: 0o700 });
      return path;
    },
  ],
  [
    'not JSON',
    async (dir: string) => {
      const path = join(dir, 'broken.json');
      await writeFile(path, '{', { mode: 0o600 });
      return path;
    },
  ],
] as const)('a sign-in path that is %s is ignored', async (_, make) => {
  expect(readCloudSignInFile(await make(await home()), RESOURCE)).toBeUndefined();
});

test.for([
  ['ran', 'nothing ran'],
  ['sent', 'nothing was sent'],
] as const)(
  "on Windows, a refused reply's message (%s) says its answer went unused and %s, since the caller's own command was never sent",
  ([outcome, nothing], { onTestFinished }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (platform === undefined) throw new Error('process.platform has no descriptor');
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', platform);
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });

    const message = unsafeSignInSocketMessage(outcome);

    expect(message).toContain(`Its answer was not used, so ${nothing}.`);
    expect(message).not.toContain('may already have acted');
    expect(message).toContain('Use Check for Updates in the app');
  },
);
