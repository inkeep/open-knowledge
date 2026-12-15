import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainFolderGone } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { livePageNames, makeFolderHostSandbox, writeAt } from './folder-host-rig.test-helper.ts';

const statx = vi.hoisted(() => {
  const state = {
    refused: false,
    served: undefined as string | undefined,
    servedReads: 0,
    asLibuvReportsWithoutStatx<Stat>(path: unknown, stat: Stat): Stat {
      if (!state.refused || !(stat instanceof Object)) return stat;
      if (!('ctimeNs' in stat) || !('ctimeMs' in stat)) return stat;
      if (path === state.served) state.servedReads += 1;
      Object.assign(stat, { birthtimeNs: stat.ctimeNs, birthtimeMs: stat.ctimeMs });
      return stat;
    },
  };
  return state;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = (async (...args: Parameters<typeof fs.lstat>) =>
    statx.asLibuvReportsWithoutStatx(
      args[0],
      await Reflect.apply(fs.lstat, fs, args),
    )) as typeof fs.lstat;
  const stat = (async (...args: Parameters<typeof fs.stat>) =>
    statx.asLibuvReportsWithoutStatx(
      args[0],
      await Reflect.apply(fs.stat, fs, args),
    )) as typeof fs.stat;
  return { ...fs, default: { ...fs, lstat, stat }, lstat, stat };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) =>
    statx.asLibuvReportsWithoutStatx(
      args[0],
      Reflect.apply(fs.lstatSync, fs, args),
    )) as typeof fs.lstatSync;
  const statSync = ((...args: Parameters<typeof fs.statSync>) =>
    statx.asLibuvReportsWithoutStatx(
      args[0],
      Reflect.apply(fs.statSync, fs, args),
    )) as typeof fs.statSync;
  const promises = {
    ...fs.promises,
    lstat: (async (...args: Parameters<typeof fs.promises.lstat>) =>
      statx.asLibuvReportsWithoutStatx(
        args[0],
        await Reflect.apply(fs.promises.lstat, fs.promises, args),
      )) as typeof fs.promises.lstat,
    stat: (async (...args: Parameters<typeof fs.promises.stat>) =>
      statx.asLibuvReportsWithoutStatx(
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
  };
});

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const AGENT_LINE = 'Agent line, written after the process lost creation times.\n';

test('on Linux, a served folder whose creation time reads as its change time once the process stops reading real creation times is still the served folder: the host keeps running, takes in a new file, writes an edit and reports nothing', async () => {
  forgetNativeSubscriptions();
  const restoreClock = installWatcherClock(createManualClock(Date.now()));
  const sandbox = await makeFolderHostSandbox({ 'kept.md': '# Kept\n' });
  onTestFinished(async () => {
    try {
      await sandbox.close();
    } finally {
      restoreClock();
      statx.refused = false;
    }
  });
  const reported: BrainFolderGone[] = [];
  const host = await sandbox.start({ onFolderGone: (gone) => reported.push(gone) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const served = lstatSync(sandbox.folder, { bigint: true });
  expect(served.birthtimeNs).not.toBe(served.ctimeNs);

  statx.served = sandbox.folder;
  statx.refused = true;
  await sandbox.write('arrived.md', '# Arrived\n');
  await host.localBrain.files.reconcile();
  expect(statx.servedReads).toBeGreaterThan(0);

  const write = await writeAt(host, 'kept.md', { content: AGENT_LINE, mode: 'append' });
  expect(write.status).toBe(200);
  expect(await host.settleProjection(10_000)).toBe(true);
  expect({
    reported,
    pages: await livePageNames(host),
    kept: readFileSync(join(sandbox.folder, 'kept.md'), 'utf8'),
  }).toEqual({
    reported: [],
    pages: expect.arrayContaining(['arrived.md', 'kept.md']),
    kept: expect.stringContaining(AGENT_LINE),
  });
});
