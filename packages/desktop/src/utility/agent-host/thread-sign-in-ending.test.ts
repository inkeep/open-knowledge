import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  readCloudSignInFile,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  holdNextRemoval,
  holdNextSignInWrite,
  removalsOf,
} from './held-sign-in-writes.test-helper.ts';
import { createThreadSignIns, threadSignInPrefix } from './thread-sign-in.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withHeldSignInWrites } = await import('./held-sign-in-writes.test-helper.ts');
  return withHeldSignInWrites(await importOriginal<typeof import('node:fs/promises')>());
});

const RESOURCE = 'https://app.example.com/v1/mcp';
const prefix = threadSignInPrefix('/host');

async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-sign-in-ending-test-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const UNTIL_DEADLINE_MS = 5_000;
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + UNTIL_DEADLINE_MS;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error('condition never held');
    await nextTurn();
  }
}

const signInsFor = (dir: string) =>
  createThreadSignIns(() => RESOURCE, {
    prefix,
    root: dir,
    launchWaitMs: 0,
    requestToken: async () => ({ kind: 'token', token: 't', expiresAt: Date.now() + 600_000 }),
  });

test.skipIf(process.platform === 'win32')(
  'a chat that ends while its sign-in file is being written keeps the folder until the write is done, and the folder is gone once the chat has ended',
  async () => {
    const dir = await root();
    const write = holdNextSignInWrite(dir);
    const signIns = signInsFor(dir);
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    const folder = dirname(path);
    expect(dirname(await write.arrived)).toBe(folder);
    expect(await exists(folder)).toBe(true);

    const ending = signIns.end('thread-1');
    await nextTurn();
    const removalsWhileWriting = removalsOf(folder);
    write.release();
    const [ended] = await Promise.allSettled([ending]);

    expect(removalsWhileWriting).toBe(0);
    expect(ended.status).toBe('fulfilled');
    expect(await exists(folder)).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a chat ended again while its sign-in file is being written or its folder is being removed reports each end done only once the folder is gone',
  async () => {
    const dir = await root();
    const write = holdNextSignInWrite(dir);
    const signIns = signInsFor(dir);
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    const folder = dirname(path);
    expect(dirname(await write.arrived)).toBe(folder);
    expect(await exists(folder)).toBe(true);

    type Ended = {
      readonly status: PromiseSettledResult<void>['status'];
      readonly folderPresent: boolean;
    };
    const ended: { first?: Ended; second?: Ended; third?: Ended } = {};
    const observe = (which: keyof typeof ended, ending: Promise<void>) =>
      Promise.allSettled([ending]).then(([result]) => {
        ended[which] = { status: result.status, folderPresent: existsSync(folder) };
      });

    const first = observe('first', signIns.end('thread-1'));
    await nextTurn();
    const second = observe('second', signIns.end('thread-1'));
    await nextTurn();
    const removal = holdNextRemoval(folder);
    write.release();
    await removal.arrived;
    const third = observe('third', signIns.end('thread-1'));
    await nextTurn();
    removal.release();
    await Promise.all([first, second, third]);

    expect(ended).toEqual({
      first: { status: 'fulfilled', folderPresent: false },
      second: { status: 'fulfilled', folderPresent: false },
      third: { status: 'fulfilled', folderPresent: false },
    });
    expect(await readdir(dir)).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a chat that ends while its token request is still pending is ended without waiting for the request, and the late answer leaves nothing behind',
  async () => {
    const dir = await root();
    const pending = Promise.withResolvers<void>();
    let requests = 0;
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: dir,
      launchWaitMs: 0,
      requestToken: async () => {
        requests += 1;
        await pending.promise;
        return { kind: 'token', token: 'late', expiresAt: Date.now() + 600_000 };
      },
    });
    onTestFinished(() => pending.resolve());
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    const folder = dirname(path);
    expect(requests).toBe(1);
    expect(await exists(folder)).toBe(true);

    const [ended] = await Promise.allSettled([signIns.end('thread-1')]);

    expect(ended.status).toBe('fulfilled');
    expect(await exists(folder)).toBe(false);
    pending.resolve();
    await nextTurn();
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a sign-in kept while its file is being written keeps its folder with the fresh file',
  async () => {
    const dir = await root();
    const write = holdNextSignInWrite(dir);
    const signIns = signInsFor(dir);
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    const folder = dirname(path);
    expect(dirname(await write.arrived)).toBe(folder);

    signIns.stopRefreshing('thread-1');
    write.release();
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 't');
    await nextTurn();

    expect(await exists(folder)).toBe(true);
    expect(removalsOf(folder)).toBe(0);
  },
);
