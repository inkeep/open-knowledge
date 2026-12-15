import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { BrainFolderGone } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock, type ManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import {
  changeFolderOnDisk,
  documentContent,
  type FolderHostSandbox,
  livePageNames,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const AGENT_LINE = 'Agent line, not yet in the file.\n';
const PROJECTION_BUDGET_MS = 10_000;

interface ServingHost {
  readonly sandbox: FolderHostSandbox;
  readonly host: LocalFolderHost;
  readonly clock: ManualClock;
  readonly reported: BrainFolderGone[];
  readonly pages: readonly string[];
  readonly movedTo: string;
  readonly holdSaves: Set<string>;
}

async function serveWithUnwrittenEdit(): Promise<ServingHost> {
  forgetNativeSubscriptions();
  const clock = createManualClock(Date.now());
  const restoreClock = installWatcherClock(clock);
  const sandbox = await makeFolderHostSandbox({
    'edited.md': '# Edited\n',
    'other.md': '# Other\n',
  });
  onTestFinished(async () => {
    try {
      await sandbox.close();
    } finally {
      restoreClock();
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
  expect(await documentContent(host, 'edited')).toContain(AGENT_LINE);
  expect(await host.settleProjection(PROJECTION_BUDGET_MS)).toBe(true);
  expect(readFileSync(join(sandbox.folder, 'edited.md'), 'utf8')).toBe('# Edited\n');
  const pages = await livePageNames(host);
  expect(pages).toEqual(expect.arrayContaining(['edited.md', 'other.md']));
  return {
    sandbox,
    host,
    clock,
    reported,
    pages,
    movedTo: `${sandbox.folder}-moved`,
    holdSaves,
  };
}

function treeOf(folder: string): Record<string, string> {
  const tree: Record<string, string> = {};
  for (const relPath of readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort()) {
    const path = join(folder, relPath);
    tree[relPath] = statSync(path).isDirectory() ? 'a folder' : readFileSync(path, 'utf8');
  }
  return tree;
}

function whatIsAt(path: string): Record<string, string> | 'not a folder' | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  return stat.isDirectory() ? treeOf(path) : 'not a folder';
}

async function openAgain(sandbox: FolderHostSandbox) {
  const reopened = await sandbox.start();
  await reopened.opening;
  expect(await reopened.settleProjection(PROJECTION_BUDGET_MS)).toBe(true);
  return {
    pages: await livePageNames(reopened),
    edit: await documentContent(reopened, 'edited'),
    file: readFileSync(join(sandbox.folder, 'edited.md'), 'utf8'),
  };
}

test('a served folder moved away stops the host: the stop is reported once, no page is removed, nothing is made at the old path, and the unwritten edit is there when the folder is opened again', async () => {
  const { sandbox, host, reported, pages, movedTo, holdSaves } = await serveWithUnwrittenEdit();

  await changeFolderOnDisk(() => renameSync(sandbox.folder, movedTo));
  holdSaves.clear();
  await expect(host.localBrain.files.reconcile()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'missing',
  });
  expect(reported).toEqual([{ folder: sandbox.folder, reason: 'missing' }]);
  expect(await livePageNames(host)).toEqual(pages);

  await host.close('folder-gone');
  expect({ reported: reported.length, oldPath: existsSync(sandbox.folder) }).toEqual({
    reported: 1,
    oldPath: false,
  });

  await changeFolderOnDisk(() => renameSync(movedTo, sandbox.folder));
  const reopened = await openAgain(sandbox);
  expect(reopened).toEqual({
    pages,
    edit: expect.stringContaining(AGENT_LINE),
    file: reopened.edit,
  });
});

test('another folder put at the served path stops the host: none of its files becomes a page, nothing is written into it, no page is removed, and the unwritten edit is kept', async () => {
  const { sandbox, host, reported, pages, movedTo, holdSaves } = await serveWithUnwrittenEdit();

  await changeFolderOnDisk(() => renameSync(sandbox.folder, movedTo));
  mkdirSync(sandbox.folder);
  writeFileSync(join(sandbox.folder, 'stranger.md'), '# Stranger\n');
  mkdirSync(join(sandbox.folder, 'nested'));
  writeFileSync(join(sandbox.folder, 'nested', 'deeper.md'), '# Deeper\n');
  const strangerFolder = treeOf(sandbox.folder);
  holdSaves.clear();
  await expect(host.localBrain.files.reconcile()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'replaced',
  });
  expect(reported).toEqual([{ folder: sandbox.folder, reason: 'replaced' }]);
  expect(await livePageNames(host)).toEqual(pages);

  await host.close('folder-gone');
  expect({ reported: reported.length, folder: treeOf(sandbox.folder) }).toEqual({
    reported: 1,
    folder: strangerFolder,
  });

  await changeFolderOnDisk(() => rmSync(sandbox.folder, { recursive: true }));
  await changeFolderOnDisk(() => renameSync(movedTo, sandbox.folder));
  const reopened = await openAgain(sandbox);
  expect(reopened).toEqual({
    pages,
    edit: expect.stringContaining(AGENT_LINE),
    file: reopened.edit,
  });
});

test('once the stop is reported no pass runs again, though the folder comes back, files change in it and every retry and timed pass comes due', async () => {
  const { sandbox, host, clock, reported, movedTo } = await serveWithUnwrittenEdit();
  const files = host.localBrain.files;
  writeFileSync(join(sandbox.folder, 'early.md'), '# Early\n');
  await files.reconcile();
  expect(
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('early.md')),
  ).toBeDefined();

  await changeFolderOnDisk(() => renameSync(sandbox.folder, movedTo));
  await expect(files.reconcile()).rejects.toMatchObject({ name: 'BrainFolderGoneError' });
  expect(reported).toHaveLength(1);

  await changeFolderOnDisk(() => renameSync(movedTo, sandbox.folder));
  writeFileSync(join(sandbox.folder, 'late.md'), '# Late\n');
  writeFileSync(join(sandbox.folder, 'other.md'), '# Other, edited on disk\n');
  await nativeSubscriptionOn(sandbox.folder).deliver([
    { type: 'create', path: join(sandbox.folder, 'late.md') },
    { type: 'update', path: join(sandbox.folder, 'other.md') },
  ]);
  clock.advance(10 * 60_000);
  await expect(files.reconcile()).rejects.toMatchObject({ name: 'BrainFolderGoneError' });

  expect({
    late: host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('late.md')),
    other: await documentContent(host, 'other'),
    reported: reported.length,
  }).toEqual({ late: undefined, other: '# Other\n', reported: 1 });
});

test('a served folder moved away while its first open is still checking the import stops the host, reported once, with nothing made at the old path', async () => {
  forgetNativeSubscriptions();
  const restoreClock = installWatcherClock(createManualClock(Date.now()));
  const sandbox = await makeFolderHostSandbox({ 'page.md': '# Page\n' });
  onTestFinished(async () => {
    try {
      await sandbox.close();
    } finally {
      restoreClock();
    }
  });
  const check = holdFirstOpenCheck();
  const reported: BrainFolderGone[] = [];
  const host = await sandbox.start({ onFolderGone: (gone) => reported.push(gone) });
  await check.checking;

  await changeFolderOnDisk(() => renameSync(sandbox.folder, `${sandbox.folder}-moved`));
  check.release();

  await expect(host.opening).rejects.toMatchObject({ name: 'BrainFolderGoneError' });
  expect(reported).toEqual([{ folder: sandbox.folder, reason: 'missing' }]);
  await host.close('folder-gone');
  expect({ reported: reported.length, atOldPath: whatIsAt(sandbox.folder) }).toEqual({
    reported: 1,
    atOldPath: null,
  });
});
