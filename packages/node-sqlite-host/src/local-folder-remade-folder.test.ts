import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrainFolderGone } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import {
  documentContent,
  livePageNames,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const remade = vi.hoisted(() => {
  const state = {
    path: undefined as string | undefined,
    predecessorFileId: undefined as bigint | undefined,
    reads: 0,
    asPredecessor<Stat>(path: unknown, stat: Stat): Stat {
      if (state.predecessorFileId === undefined || path !== state.path) return stat;
      if (!(stat instanceof Object) || !('ino' in stat)) return stat;
      state.reads += 1;
      Object.assign(stat, {
        ino:
          typeof stat.ino === 'bigint' ? state.predecessorFileId : Number(state.predecessorFileId),
      });
      return stat;
    },
  };
  return state;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = (async (...args: Parameters<typeof fs.lstat>) =>
    remade.asPredecessor(args[0], await Reflect.apply(fs.lstat, fs, args))) as typeof fs.lstat;
  const stat = (async (...args: Parameters<typeof fs.stat>) =>
    remade.asPredecessor(args[0], await Reflect.apply(fs.stat, fs, args))) as typeof fs.stat;
  return { ...fs, default: { ...fs, lstat, stat }, lstat, stat };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) =>
    remade.asPredecessor(args[0], Reflect.apply(fs.lstatSync, fs, args))) as typeof fs.lstatSync;
  const statSync = ((...args: Parameters<typeof fs.statSync>) =>
    remade.asPredecessor(args[0], Reflect.apply(fs.statSync, fs, args))) as typeof fs.statSync;
  const promises = {
    ...fs.promises,
    lstat: (async (...args: Parameters<typeof fs.promises.lstat>) =>
      remade.asPredecessor(
        args[0],
        await Reflect.apply(fs.promises.lstat, fs.promises, args),
      )) as typeof fs.promises.lstat,
    stat: (async (...args: Parameters<typeof fs.promises.stat>) =>
      remade.asPredecessor(
        args[0],
        await Reflect.apply(fs.promises.stat, fs.promises, args),
      )) as typeof fs.promises.stat,
  };
  return {
    ...fs,
    default: { ...fs, lstatSync, statSync, promises },
    lstatSync,
    statSync,
    promises,
  };
});

vi.mock('../../daemon/src/index.ts', async (importOriginal) => {
  const daemon = await importOriginal<typeof import('../../daemon/src/index.ts')>();
  return {
    ...daemon,
    fsIdentityOf: (info: Parameters<typeof daemon.fsIdentityOf>[0]) =>
      daemon.fsIdentityOf(info, 'linux', true),
    statKeepsBirthTimesNow: () => true,
  };
});

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const AGENT_LINE = 'Agent line, not yet in the file.\n';

test('on Linux, a folder made again at the served path that reports its predecessor file id and a creation time of its own stops the host, and nothing is written into it', async () => {
  forgetNativeSubscriptions();
  const restoreClock = installWatcherClock(createManualClock(Date.now()));
  const sandbox = await makeFolderHostSandbox({
    'edited.md': '# Edited\n',
    'other.md': '# Other\n',
  });
  onTestFinished(async () => {
    try {
      await sandbox.close();
    } finally {
      restoreClock();
      remade.predecessorFileId = undefined;
    }
  });
  const holdSaves = new Set(['edited.md']);
  const reported: BrainFolderGone[] = [];
  const host = await sandbox.start({
    holdPublication: (relPath) => holdSaves.has(relPath),
    onFolderGone: (gone) => reported.push(gone),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const write = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    'edited.md',
    { content: AGENT_LINE, mode: 'append' },
    { create: false },
  );
  expect(write.status).toBe(200);
  const pages = await livePageNames(host);
  expect(pages).toEqual(expect.arrayContaining(['edited.md', 'other.md']));

  const predecessor = await lstat(sandbox.folder, { bigint: true });
  const movedTo = `${sandbox.folder}-moved`;
  renameSync(sandbox.folder, movedTo);
  mkdirSync(sandbox.folder);
  const remadeFolder = await lstat(sandbox.folder, { bigint: true });
  expect(remadeFolder.birthtimeNs).not.toBe(predecessor.birthtimeNs);
  remade.path = sandbox.folder;
  remade.predecessorFileId = predecessor.ino;
  holdSaves.clear();

  await expect(host.localBrain.files.reconcile()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'replaced',
  });
  expect(remade.reads).toBeGreaterThan(0);
  expect(reported).toEqual([{ folder: sandbox.folder, reason: 'replaced' }]);
  expect(await livePageNames(host)).toEqual(pages);

  await host.close('folder-gone');
  expect({ reported: reported.length, remade: readdirSync(sandbox.folder) }).toEqual({
    reported: 1,
    remade: [],
  });

  remade.predecessorFileId = undefined;
  rmSync(sandbox.folder, { recursive: true });
  renameSync(movedTo, sandbox.folder);
  const reopened = await sandbox.start();
  await reopened.opening;
  expect(await reopened.settleProjection(10_000)).toBe(true);
  expect({
    pages: await livePageNames(reopened),
    edit: await documentContent(reopened, 'edited'),
    file: readFileSync(join(sandbox.folder, 'edited.md'), 'utf8'),
  }).toEqual({
    pages,
    edit: expect.stringContaining(AGENT_LINE),
    file: await documentContent(reopened, 'edited'),
  });
});
