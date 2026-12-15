import { type Dirent, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  documentContent,
  documentHistory,
  documentIdOf,
  fileActions,
  listing,
  makeFolderHostSandbox,
  moveFolder,
  movePage,
  onDisk,
  rootFolders,
  settledOrRefusal,
  trashedPaths,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const rootRead = vi.hoisted(
  (): { armed?: { path: string; afterRead: (entries: readonly Dirent[]) => void } } => ({}),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = new Proxy(fs.readdir, {
    async apply(read, receiver, args) {
      const armed = rootRead.armed;
      const caller =
        armed && args[0] === armed.path && args[1]?.withFileTypes
          ? new Error().stack?.split('\n')[2]?.trimStart()
          : undefined;
      const entries = await Reflect.apply(read, receiver, args);
      if (armed && rootRead.armed === armed && caller?.startsWith('at walkFolder (')) {
        delete rootRead.armed;
        armed.afterRead(entries);
      }
      return entries;
    },
  });
  return { ...fs, readdir, default: { ...fs, readdir } };
});

const NOTES_EDIT = '# Notes\n\nAgent edit.\n';

async function recordedFolders(host: LocalFolderHost) {
  return (
    await host.localBrain.project.db.query<{ folder: string; recordedAt: string }>(
      `SELECT f.name AS folder, m.rel_path AS recordedAt FROM local_projected_folders m
      JOIN folders f ON f.folder_id = m.folder_id WHERE f.deleted_at IS NULL ORDER BY f.name`,
      [],
    )
  ).rows;
}

async function renamedFolderWaiting(held: readonly string[]) {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    'ok-old-folder-comes-back-',
  );
  onTestFinished(() => sandbox.close());
  const holding = new Set(['moved', ...held]);
  const host = await sandbox.start({ holdPublication: (relPath) => holding.has(relPath) });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  await moveFolder(host, 'sub', 'moved');
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');
  expect({ oldFolder: listing(oldFolder), newFolder: listing(newFolder) }).toEqual({
    oldFolder: [],
    newFolder: ['a.md', 'b.md'],
  });
  return { sandbox, host, files, holding, oldFolder, newFolder };
}

async function passesUntilReleased(
  host: LocalFolderHost,
  bound: number,
): Promise<readonly unknown[]> {
  const holds: unknown[] = [];
  do holds.push((await host.localBrain.files.reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < bound);
  return holds;
}

test('a renamed folder lands once released after another folder makes its removed old folder again for a page whose edit has not reached disk, and that page is saved there', async () => {
  const { sandbox, host, files, holding, oldFolder, newFolder } = await renamedFolderWaiting([
    'sub/notes.md',
  ]);
  writeFileSync(join(oldFolder, 'notes.md'), '# Notes\n');
  await files.reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'sub']);
  expect(await writeAsAgent(host, 'sub/notes', NOTES_EDIT)).toMatchObject({ saved: false });
  rmSync(oldFolder, { recursive: true });
  await files.reconcile();
  await files.reconcile();
  expect(listing(oldFolder)).toEqual([]);

  holding.clear();
  const holds = await passesUntilReleased(host, ['land moved', 'save notes.md'].length + 1);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    notes: await onDisk(join(oldFolder, 'notes.md')),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.md'],
    notes: NOTES_EDIT,
    newFolder: ['a.md', 'b.md'],
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
  expect(await writeAsAgent(host, 'moved/later', '# Later\n')).toEqual({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(sandbox.folder, 'moved', 'later.md'))).toBe('# Later\n');
});

test('a renamed folder lands once released after its old folder is replaced by hand with a folder holding a new page, which becomes a folder of its own', async () => {
  const { host, files, holding, oldFolder, newFolder } = await renamedFolderWaiting([]);
  rmSync(oldFolder, { recursive: true });
  mkdirSync(oldFolder);
  writeFileSync(join(oldFolder, 'notes.md'), '# Notes\n');
  await files.reconcile();
  await files.reconcile();

  holding.clear();
  const holds = await passesUntilReleased(host, ['take sub in', 'land moved'].length + 1);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    notes: await onDisk(join(oldFolder, 'notes.md')),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.md'],
    notes: '# Notes\n',
    newFolder: ['a.md', 'b.md'],
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

test('a renamed folder lands once released after its emptied old folder is removed by hand and another empty folder is renamed onto the old name and lands there first', async () => {
  const { sandbox, host, files, holding, oldFolder, newFolder } = await renamedFolderWaiting([]);
  const other = join(sandbox.folder, 'other');
  mkdirSync(other);
  await files.reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'other']);
  rmSync(oldFolder, { recursive: true });
  await files.reconcile();
  holding.add('sub');
  await moveFolder(host, 'other', 'sub');
  await files.reconcile();
  holding.delete('sub');
  await files.reconcile();
  await files.reconcile();
  expect({ oldFolder: listing(oldFolder), other: listing(other) }).toEqual({
    oldFolder: [],
    other: 'absent',
  });

  holding.clear();
  const holds = await passesUntilReleased(host, ['land moved'].length + 1);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    other: listing(other),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: [],
    other: 'absent',
    newFolder: ['a.md', 'b.md'],
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

test('a renamed folder whose old folder is replaced by hand with an empty folder no folder lives in stays held as replaced at both names', async () => {
  const { sandbox, host, files, holding, oldFolder, newFolder } = await renamedFolderWaiting([]);
  renameSync(oldFolder, join(sandbox.root, 'sub-aside'));
  mkdirSync(oldFolder);
  await files.reconcile();

  holding.clear();
  await files.reconcile();
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders?.map(({ relPath, reason }) => ({ relPath, reason })),
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: [
      { relPath: 'sub', reason: 'folder-replaced' },
      { relPath: 'moved', reason: 'folder-replaced' },
    ],
    oldFolder: [],
    newFolder: ['a.md', 'b.md'],
    folders: ['moved'],
    settled: 'Local files have unresolved changes (replaced folders: moved, sub)',
  });
});

test.each(['before the directory read', 'after the directory read'])(
  'a renamed folder whose old folder another folder lives in leaves that folder held as replaced with its files untouched when it is moved aside by hand and a new folder takes its name, saves new pages in the new name, is not deleted in the app while it is held, and lands once that folder is moved aside by hand, which is then deleted in the app and stays deleted (%s)',
  async (order) => {
    const { sandbox, host, files, holding, oldFolder, newFolder } = await renamedFolderWaiting([]);
    writeFileSync(join(oldFolder, 'notes.md'), '# Notes\n');
    await files.reconcile();
    expect(await rootFolders(host)).toEqual(['moved', 'sub']);
    const aside = join(sandbox.folder, 'sub-aside');
    const replaceFolder = () => {
      renameSync(oldFolder, aside);
      mkdirSync(oldFolder);
      writeFileSync(join(oldFolder, 'notes.md'), '# New notes\n');
    };
    const beforeRead = order === 'before the directory read';
    let asideWasListed: boolean | undefined;
    onTestFinished(() => {
      delete rootRead.armed;
    });
    if (beforeRead) replaceFolder();
    rootRead.armed = {
      path: sandbox.folder,
      afterRead: (entries) => {
        asideWasListed = entries.some((entry) => entry.name === 'sub-aside');
        if (!beforeRead) replaceFolder();
      },
    };
    await files.reconcile();
    expect(asideWasListed).toBe(beforeRead);

    holding.clear();
    await files.reconcile();
    const last = await files.reconcile();
    const saved = await writeAsAgent(host, 'moved/later', '# Later\n');

    expect({
      heldFolders: last.projection.heldFolders?.map(
        ({ relPath, reason }) => `${relPath} ${reason}`,
      ),
      recorded: await recordedFolders(host),
      oldFolder: listing(oldFolder),
      notes: await onDisk(join(oldFolder, 'notes.md')),
      aside: listing(aside),
      asideNotes: await onDisk(join(aside, 'notes.md')),
      saved,
      later: await onDisk(join(newFolder, 'later.md')),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: ['sub folder-replaced'],
      recorded: [
        { folder: 'moved', recordedAt: 'sub' },
        { folder: 'sub', recordedAt: 'sub' },
        { folder: 'sub-aside', recordedAt: 'sub-aside' },
      ],
      oldFolder: ['notes.md'],
      notes: '# New notes\n',
      aside: ['notes.md'],
      asideNotes: '# Notes\n',
      saved: { outcome: 'applied', saved: true },
      later: '# Later\n',
      settled: 'Local files have unresolved changes (replaced folders: sub)',
    });

    const history = await documentHistory(host, 'sub/notes.md');
    const refused = await fileActions(host).delete({ kind: 'folder', path: 'sub' });

    expect({
      refused,
      recorded: await recordedFolders(host),
      oldFolder: listing(oldFolder),
      notes: await documentContent(host, 'sub/notes'),
      versions: history.versions.length,
      history: await documentHistory(host, 'sub/notes.md'),
      trashed: await trashedPaths(host),
    }).toEqual({
      refused: {
        status: 409,
        body: {
          defined: true,
          code: 'CONCURRENT_OPERATION',
          message:
            'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder sub to the trash, since items in the brain are still moving into or out of place. Delete sub again once they have.',
        },
      },
      recorded: [
        { folder: 'moved', recordedAt: 'sub' },
        { folder: 'sub', recordedAt: 'sub' },
        { folder: 'sub-aside', recordedAt: 'sub-aside' },
      ],
      oldFolder: ['notes.md'],
      notes: '# New notes\n',
      versions: 1,
      history,
      trashed: [],
    });

    const byHand = join(sandbox.folder, 'sub-new');
    renameSync(oldFolder, byHand);
    const holds = await passesUntilReleased(host, ['land moved'].length + 1);
    const notesId = await documentIdOf(host, 'sub-new/notes.md');
    const deleted = await fileActions(host).delete({
      kind: 'folder',
      path: 'sub-new',
      includeDeleted: true,
    });
    expect(deleted, JSON.stringify(deleted.body)).toMatchObject({
      status: 200,
      body: {
        folder: { path: 'sub-new' },
        deleted: [{ kind: 'document', documentId: notesId }],
      },
    });
    await files.reconcile();
    await files.reconcile();

    expect({
      heldFolders: holds.at(-1),
      recorded: await recordedFolders(host),
      byHand: listing(byHand),
      aside: listing(aside),
      asideNotes: await onDisk(join(aside, 'notes.md')),
      newFolder: listing(newFolder),
      trashed: await trashedPaths(host),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: undefined,
      recorded: [
        { folder: 'moved', recordedAt: 'moved' },
        { folder: 'sub-aside', recordedAt: 'sub-aside' },
      ],
      byHand: 'absent',
      aside: ['notes.md'],
      asideNotes: '# Notes\n',
      newFolder: ['a.md', 'b.md', 'later.md'],
      trashed: ['sub', 'sub-new'],
      settled: 'ran',
    });
    expect(listing(oldFolder)).toEqual('absent');
  },
);

test.each<{
  kind: string;
  files: Readonly<Record<string, string>>;
  waiting: string;
  movedInApp: readonly string[];
  destination: string;
  newFolder: readonly string[];
}>([
  {
    kind: 'its own page',
    files: { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    waiting: 'a.md',
    movedInApp: [],
    destination: 'moved/a.md',
    newFolder: ['b.md'],
  },
  {
    kind: 'a page moved in the app to the top of the project',
    files: { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n', 'sub/r.md': '# R\n' },
    waiting: 'r.md',
    movedInApp: ['r.md'],
    destination: 'r.md',
    newFolder: ['a.md', 'b.md'],
  },
  {
    kind: 'a page moved in the app into another folder',
    files: {
      'sub/a.md': '# A\n',
      'sub/b.md': '# B\n',
      'sub/t.md': '# T\n',
      'third/keep.md': '# Keep\n',
    },
    waiting: 't.md',
    movedInApp: ['third/t.md'],
    destination: 'third/t.md',
    newFolder: ['a.md', 'b.md'],
  },
])(
  'a renamed folder whose old folder still holds $kind, waiting to move, stays held as replaced when that folder is replaced by hand with one holding a different file at the page path, which stays where it is until the person removes that folder, and then the page reaches its destination with its text',
  async ({ files: seeded, waiting, movedInApp, destination, newFolder: newItems }) => {
    const sandbox = await makeFolderHostSandbox(seeded, 'ok-old-folder-comes-back-');
    onTestFinished(() => sandbox.close());
    const holding = new Set(['moved', destination]);
    const host = await sandbox.start({ holdPublication: (relPath) => holding.has(relPath) });
    await host.opening;
    const files = host.localBrain.files;
    await files.reconcile();
    for (const toPath of movedInApp) {
      expect(await movePage(host, `sub/${waiting}`, toPath)).toBe(200);
      await files.reconcile();
    }
    await moveFolder(host, 'sub', 'moved');
    await files.reconcile();
    const oldFolder = join(sandbox.folder, 'sub');
    const newFolder = join(sandbox.folder, 'moved');
    expect({ oldFolder: listing(oldFolder), newFolder: listing(newFolder) }).toEqual({
      oldFolder: [waiting],
      newFolder: newItems,
    });
    const aside = join(sandbox.root, 'sub-aside');
    renameSync(oldFolder, aside);
    mkdirSync(oldFolder);
    writeFileSync(join(oldFolder, waiting), '# Other\n');
    writeFileSync(join(oldFolder, 'notes.md'), '# Notes\n');
    await files.reconcile();
    expect(await rootFolders(host)).toContain('sub');

    holding.clear();
    await files.reconcile();
    const last = await files.reconcile();

    expect({
      heldFolders: last.projection.heldFolders?.map(
        ({ relPath, reason }) => `${relPath} ${reason}`,
      ),
      oldFolder: listing(oldFolder),
      other: await onDisk(join(oldFolder, waiting)),
      newFolder: listing(newFolder),
      atDestination: await onDisk(join(sandbox.folder, destination)),
      trashed: await trashedPaths(host),
      aside: await onDisk(join(aside, waiting)),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: ['sub folder-replaced', 'moved folder-replaced'],
      oldFolder: [waiting, 'notes.md'].sort(),
      other: '# Other\n',
      newFolder: newItems,
      atDestination: null,
      trashed: [],
      aside: seeded[`sub/${waiting}`],
      settled: 'Local files have unresolved changes (replaced folders: moved, sub)',
    });

    rmSync(oldFolder, { recursive: true });
    const holds = await passesUntilReleased(host, ['land the page'].length + 1);

    expect({
      heldFolders: holds.at(-1),
      atDestination: await onDisk(join(sandbox.folder, destination)),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: undefined,
      atDestination: await documentContent(host, destination.replace(/\.md$/, '')),
      settled: 'ran',
    });
  },
);
