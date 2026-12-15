import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { LocalBrainImport } from '@inkeep/openknowledge-local-brain';
import { AcpThreadManager } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import { changeFolderOnDisk, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

interface StartHold {
  readonly reached: Promise<void>;
  release(): void;
}

function holdStartAtThreadInit(): StartHold {
  const init = AcpThreadManager.prototype.init;
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const spy = vi.spyOn(AcpThreadManager.prototype, 'init').mockImplementationOnce(async function (
    this: AcpThreadManager,
  ) {
    reached.resolve();
    await held.promise;
    return init.apply(this);
  });
  onTestFinished(() => {
    held.resolve();
    spy.mockRestore();
  });
  return { reached: reached.promise, release: () => held.resolve() };
}

function holdStartAfterImportStage(): StartHold {
  const stage = LocalBrainImport.prototype.stage;
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const spy = vi.spyOn(LocalBrainImport.prototype, 'stage').mockImplementationOnce(async function (
    this: LocalBrainImport,
    ...args: Parameters<LocalBrainImport['stage']>
  ) {
    const staged = await stage.apply(this, args);
    reached.resolve();
    await held.promise;
    return staged;
  });
  onTestFinished(() => {
    held.resolve();
    spy.mockRestore();
  });
  return { reached: reached.promise, release: () => held.resolve() };
}

async function outcome(settling: Promise<unknown> | undefined): Promise<string> {
  try {
    await settling;
    return 'settled';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function closeWhileStarting(hold: () => StartHold) {
  const sandbox = await makeFolderHostSandbox(
    { 'welcome.md': '# Welcome\n' },
    'ok-folder-host-rig-close-',
  );
  const check = holdFirstOpenCheck();
  const startup = hold();
  const starting = sandbox.start();
  onTestFinished(async () => {
    startup.release();
    check.release();
    try {
      await starting.then(
        (host) => host.close(),
        () => undefined,
      );
    } finally {
      await sandbox.close();
    }
  });
  await startup.reached;

  const closing = sandbox.close();
  startup.release();
  const host = await starting;
  await Promise.race([check.aborted, closing]);
  check.release();
  await closing;

  return { opening: await outcome(host.opening), folderLeft: existsSync(sandbox.root) };
}

test('closing a sandbox while a host it started is still starting closes that host before it removes the folder', async () => {
  expect(await closeWhileStarting(holdStartAtThreadInit)).toEqual({
    opening: 'The local project closed before its first import check finished',
    folderLeft: false,
  });
});

test('closing a sandbox while a host start that already read the folder identity is still running keeps the start from writing a new folder in its place', async () => {
  expect(await closeWhileStarting(holdStartAfterImportStage)).toEqual({
    opening: 'The local project closed before its first import check finished',
    folderLeft: false,
  });
});

test('a folder change succeeds after Windows releases a sharing refusal', async () => {
  let attempts = 0;
  await expect(
    changeFolderOnDisk(
      () => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('File is open'), { code: 'EPERM' });
      },
      { platform: 'win32' },
    ),
  ).resolves.toBeUndefined();
  expect(attempts).toBe(3);
});

test('a folder change made of steps repeats only the step Windows refused', async () => {
  const ran: string[] = [];
  let refusals = 0;
  await changeFolderOnDisk(
    [
      () => ran.push('create'),
      () => {
        ran.push('remove');
        refusals += 1;
        if (refusals === 1) throw Object.assign(new Error('File is open'), { code: 'EBUSY' });
      },
      () => ran.push('rename'),
    ],
    { platform: 'win32' },
  );
  expect(ran).toEqual(['create', 'remove', 'remove', 'rename']);
});

test.each(['EBUSY', 'EACCES'])('a folder change can recover from %s on Windows', async (code) => {
  let attempts = 0;
  await expect(
    changeFolderOnDisk(
      () => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('File is open'), { code });
      },
      { platform: 'win32' },
    ),
  ).resolves.toBeUndefined();
  expect(attempts).toBe(3);
});

test('a folder change propagates an unrelated error without repeating it', async () => {
  const failure = Object.assign(new Error('Disk failure'), { code: 'EIO' });
  let attempts = 0;
  await expect(
    changeFolderOnDisk(
      () => {
        attempts += 1;
        throw failure;
      },
      { platform: 'win32' },
    ),
  ).rejects.toBe(failure);
  expect(attempts).toBe(1);
});

test.each(['darwin', 'linux'] as const)(
  'a folder change on %s propagates a permission error without repeating it',
  async (platform) => {
    const failure = Object.assign(new Error('Permission denied'), { code: 'EPERM' });
    let attempts = 0;
    await expect(
      changeFolderOnDisk(
        () => {
          attempts += 1;
          throw failure;
        },
        { platform },
      ),
    ).rejects.toBe(failure);
    expect(attempts).toBe(1);
  },
);

test('a folder change that Windows keeps refusing until its wait budget runs out fails with that refusal as its cause', async () => {
  const now = vi.spyOn(performance, 'now');
  onTestFinished(() => now.mockRestore());
  now.mockReturnValueOnce(0).mockReturnValue(Number.MAX_SAFE_INTEGER);
  const failure = Object.assign(new Error('File stays open'), { code: 'EPERM' });
  let attempts = 0;
  await expect(
    changeFolderOnDisk(
      () => {
        attempts += 1;
        throw failure;
      },
      { platform: 'win32' },
    ),
  ).rejects.toMatchObject({ cause: failure });
  expect(attempts).toBe(1);
});

test('a folder change lets asynchronous work that holds the folder finish between attempts', async () => {
  let released = false;
  const pendingRead = readFile(import.meta.filename).then(() => {
    released = true;
  });
  let attempts = 0;
  await changeFolderOnDisk(
    () => {
      attempts += 1;
      if (!released) throw Object.assign(new Error('File is open'), { code: 'EPERM' });
    },
    { platform: 'win32' },
  );
  await pendingRead;
  expect(attempts).toBeGreaterThan(1);
});
