import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { LocalFileSyncPass } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import { folderListingPath, leafNameOf } from './files-listing.test-helper.ts';
import {
  call,
  documentContent,
  type FolderHostSandbox,
  fileActions,
  listing,
  makeFolderHostSandbox,
  onDisk,
  openState,
  settledOrRefusal,
  stopLikeACrash,
  stoppedSaveIn,
  unsettledObligations,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const disk = vi.hoisted(() => ({
  stopAt: undefined as string | undefined,
  beforeStop: undefined as (() => void | Promise<void>) | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const stopAfterLanding = async (to: string): Promise<void> => {
    if (disk.stopAt === undefined || to !== disk.stopAt) return;
    const beforeStop = disk.beforeStop;
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
    await beforeStop?.();
    throw new Error('the host stopped right after the page landed');
  };
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      await server.tracedRename(from, to, publish);
      await stopAfterLanding(to);
    },
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      const exchanged = await server.tracedExchange(from, to, exchange);
      await stopAfterLanding(to);
      return exchanged;
    },
  };
});

const PAGES = { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' };
const AGENT_TEXT = '# A\n\nAgent line.\n';
const EDITED_OUTSIDE = '# A\n\nEdited outside.\n';
const USER_NOTES = 'My own notes.\n';
const AGENT_NOTES = 'My own notes.\n\nAgent note.\n';
const MERGED_TEXT = '# A\n\nAgent line.\n\nEdited outside.\n';
const NOT_UTF8 = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);

const PAGE_SWAP_HOLDS_A_STOPPED_SAVE = process.platform === 'darwin';

async function itemsIn(host: LocalFolderHost, parentPath: string): Promise<string[]> {
  const { status, body } = await call(host, 'GET', folderListingPath(parentPath));
  expect(status).toBe(200);
  return knownRows(FilePageSchema.parse(body).items)
    .map((item) => `${item.kind} ${leafNameOf(item)}`)
    .sort();
}

function topLevel(host: LocalFolderHost): Promise<string[]> {
  return itemsIn(host, '');
}

async function pageStatus(host: LocalFolderHost, documentPath: string): Promise<number> {
  const { status } = await call(
    host,
    'GET',
    `documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
  );
  return status;
}

function heldFolders(pass: LocalFileSyncPass): string[] {
  return (pass.projection.heldFolders ?? []).map(({ relPath, reason }) => `${relPath}: ${reason}`);
}

async function reconcileNotingFolder(host: LocalFolderHost, folder: string) {
  try {
    const pass = await host.localBrain.files.reconcile();
    const left = listing(folder);
    return {
      noted: left === 'absent' ? 'folder absent' : `folder holds ${left.join(', ')}`,
      pass,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { noted: `pass rejected: ${message}`, pass: undefined };
  }
}

type NotedPass = Awaited<ReturnType<typeof reconcileNotingFolder>>;

async function folderState(
  host: LocalFolderHost,
  passes: readonly NotedPass[],
  documentPaths: readonly string[],
) {
  const last = passes.at(-1)?.pass;
  const pages: Record<string, number> = {};
  for (const documentPath of documentPaths)
    pages[documentPath] = await pageStatus(host, documentPath);
  return {
    afterEachPass: passes.map(({ noted }) => noted),
    topLevel: await topLevel(host),
    pages,
    heldFolders: last === undefined ? 'no pass' : heldFolders(last),
    ...(await openState(host)),
    unsettled: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  };
}

function landedInTheRenamedFolder(passes: readonly NotedPass[]) {
  return {
    afterEachPass: passes.map(() => 'folder absent'),
    topLevel: ['folder moved'],
    pages: {},
    heldFolders: [],
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
    settled: 'ran',
    newFolder: ['a.md', 'b.md'],
    a: AGENT_TEXT,
    page: AGENT_TEXT,
  };
}

async function aSandboxWithAFolderOfPages(): Promise<FolderHostSandbox> {
  const sandbox = await makeFolderHostSandbox(PAGES, 'ok-stopped-save-old-folder-removed-');
  onTestFinished(() => sandbox.close());
  onTestFinished(() => {
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
  });
  return sandbox;
}

async function aPageSaveStoppedOnAnOutsideEdit() {
  const sandbox = await aSandboxWithAFolderOfPages();
  const heldIntake = new Set<string>();
  const heldPublications = new Set<string>();
  const host = await sandbox.start({
    holdIntake: (relPath) => heldIntake.has(relPath),
    holdPublication: (relPath) => heldPublications.has(relPath),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const page = join(sandbox.folder, 'sub', 'a.md');

  heldIntake.add('sub/a.md');
  disk.stopAt = page;
  disk.beforeStop = () => writeFileSync(page, EDITED_OUTSIDE);
  expect(await writeAsAgent(host, 'sub/a', AGENT_TEXT)).toMatchObject({ saved: false });
  expect(disk.stopAt).toBeUndefined();
  expect(await openState(host)).toEqual({
    conflicts: ['recovery-required'],
    publicationsInFlight: 1,
  });

  return {
    host,
    oldFolder: join(sandbox.folder, 'sub'),
    newFolder: join(sandbox.folder, 'moved'),
    holdPublication: (relPath: string) => heldPublications.add(relPath),
    releasePublications: () => heldPublications.clear(),
  };
}

async function aFolderRenamedWhileOneOfItsPagesWaits(
  beforeTheRename?: (oldFolder: string) => void,
) {
  const stopped = await aPageSaveStoppedOnAnOutsideEdit();
  const files = stopped.host.localBrain.files;
  beforeTheRename?.(stopped.oldFolder);
  await files.reconcile();
  const { status } = await fileActions(stopped.host).move({
    kind: 'folder',
    fromPath: 'sub',
    toPath: 'moved',
  });
  expect(status).toBe(200);
  await files.reconcile();
  await files.reconcile();
  return stopped;
}

async function removedByHandThenSettled(host: LocalFolderHost, oldFolder: string) {
  rmSync(oldFolder, { recursive: true });
  return [
    await reconcileNotingFolder(host, oldFolder),
    await reconcileNotingFolder(host, oldFolder),
  ];
}

async function theRenamedFolderHoldingTheMergedPage(host: LocalFolderHost, newFolder: string) {
  return {
    newFolder: listing(newFolder),
    a: await onDisk(join(newFolder, 'a.md')),
    page: await documentContent(host, 'moved/a'),
    ...(await openState(host)),
    unsettled: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  };
}

const MERGED_AND_SETTLED = {
  newFolder: ['a.md', 'b.md'],
  a: MERGED_TEXT,
  page: MERGED_TEXT,
  conflicts: [],
  publicationsInFlight: 0,
  unsettled: [],
  settled: 'ran',
};

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE).each([
  { userFile: false, holding: 'only its pages' },
  { userFile: true, holding: 'a file of the user too' },
])(
  'a folder renamed while one of its pages waits on an outside edit moves whole under its new name, holding $holding, with that edit merged into the page and nothing left at the old name',
  async ({ userFile }) => {
    const { host, oldFolder, newFolder } = await aFolderRenamedWhileOneOfItsPagesWaits((folder) => {
      if (userFile) writeFileSync(join(folder, 'notes.txt'), USER_NOTES);
    });

    expect({
      oldFolder: listing(oldFolder),
      topLevel: await topLevel(host),
      ...(await theRenamedFolderHoldingTheMergedPage(host, newFolder)),
    }).toEqual({
      oldFolder: 'absent',
      topLevel: ['folder moved'],
      ...MERGED_AND_SETTLED,
      newFolder: userFile ? ['a.md', 'b.md', 'notes.txt'] : ['a.md', 'b.md'],
    });

    expect(await writeAsAgent(host, 'moved/c', '# C\n')).toMatchObject({ outcome: 'applied' });
    await host.localBrain.files.reconcile();
    expect(await onDisk(join(newFolder, 'c.md'))).toBe('# C\n');
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  'a folder made in the app at the old name of a folder renamed while one of its pages waits on an outside edit lands empty, beside the renamed folder holding that page with the edit merged',
  async () => {
    const { host, oldFolder, newFolder } = await aFolderRenamedWhileOneOfItsPagesWaits();
    expect(await fileActions(host).createFolder({ path: 'sub' })).toMatchObject({
      status: 201,
    });
    await host.localBrain.files.reconcile();

    expect({
      oldFolder: listing(oldFolder),
      topLevel: await topLevel(host),
      ...(await theRenamedFolderHoldingTheMergedPage(host, newFolder)),
    }).toEqual({
      oldFolder: [],
      topLevel: ['folder moved', 'folder sub'],
      ...MERGED_AND_SETTLED,
    });
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a folder a user file made at the old name of a folder renamed while one of its pages waits on an outside edit comes back with its page and that page's unsaved edit when removed by hand, beside the renamed folder holding the merged page",
  async () => {
    const { host, oldFolder, newFolder, holdPublication, releasePublications } =
      await aFolderRenamedWhileOneOfItsPagesWaits();
    mkdirSync(oldFolder);
    writeFileSync(join(oldFolder, 'notes.md'), USER_NOTES);
    await host.localBrain.files.reconcile();
    holdPublication('sub/notes.md');
    expect({
      written: await writeAsAgent(host, 'sub/notes', AGENT_NOTES),
      topLevel: await topLevel(host),
      notesOnDisk: await onDisk(join(oldFolder, 'notes.md')),
    }).toEqual({
      written: { outcome: 'projection_held', saved: false },
      topLevel: ['folder moved', 'folder sub'],
      notesOnDisk: USER_NOTES,
    });

    await removedByHandThenSettled(host, oldFolder);
    releasePublications();
    await reconcileNotingFolder(host, oldFolder);

    expect({
      topLevel: await topLevel(host),
      notesPage: await documentContent(host, 'sub/notes'),
      notesOnDisk: await onDisk(join(oldFolder, 'notes.md')),
      pageBackInTheOldFolder: existsSync(join(oldFolder, 'a.md')),
      ...(await theRenamedFolderHoldingTheMergedPage(host, newFolder)),
    }).toEqual({
      topLevel: ['folder moved', 'folder sub'],
      notesPage: AGENT_NOTES,
      notesOnDisk: AGENT_NOTES,
      pageBackInTheOldFolder: false,
      ...MERGED_AND_SETTLED,
    });
  },
);

async function aFolderRenameHeldByAPageFileThatIsNotUtf8() {
  const sandbox = await aSandboxWithAFolderOfPages();
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');
  writeFileSync(join(oldFolder, 'a.md'), NOT_UTF8);
  await files.reconcile();
  expect(
    await fileActions(host).move({
      kind: 'folder',
      fromPath: 'sub',
      toPath: 'moved',
    }),
  ).toMatchObject({ status: 200 });
  await files.reconcile();
  await files.reconcile();
  expect({ oldFolder: listing(oldFolder), newFolder: listing(newFolder) }).toEqual({
    oldFolder: ['a.md', 'b.md'],
    newFolder: 'absent',
  });
  return { host, oldFolder, newFolder };
}

test.each([
  {
    maker: 'the app',
    make: async (host: LocalFolderHost) => {
      expect(await fileActions(host).createFolder({ path: 'sub' })).toMatchObject({
        status: 201,
      });
    },
  },
  {
    maker: 'a user file',
    make: async (_host: LocalFolderHost, oldFolder: string) => {
      writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
    },
  },
])(
  'a folder $maker made at the old name of a folder whose rename waits on a page file that is not valid UTF-8 leaves the brain when that old folder is removed by hand, and the renamed folder lands',
  async ({ make }) => {
    const { host, oldFolder, newFolder } = await aFolderRenameHeldByAPageFileThatIsNotUtf8();
    await make(host, oldFolder);
    await host.localBrain.files.reconcile();
    expect({
      topLevel: await topLevel(host),
      oldFolderHoldsThePage: existsSync(join(oldFolder, 'a.md')),
    }).toEqual({
      topLevel: ['folder moved', 'folder sub'],
      oldFolderHoldsThePage: true,
    });

    const passes = await removedByHandThenSettled(host, oldFolder);

    expect({
      ...(await folderState(host, passes, [])),
      newFolder: listing(newFolder),
      a: await onDisk(join(newFolder, 'a.md')),
    }).toEqual({
      afterEachPass: ['folder absent', 'folder absent'],
      topLevel: ['folder moved'],
      pages: {},
      heldFolders: [],
      conflicts: [],
      publicationsInFlight: 0,
      unsettled: [],
      settled: 'ran',
      newFolder: ['a.md', 'b.md'],
      a: PAGES['sub/a.md'],
    });
  },
);

test('a folder made in the app at the old name of a folder whose rename waits on a page file that is not valid UTF-8 stays in the brain while that old folder is still on disk but ignored', async () => {
  const { host, oldFolder } = await aFolderRenameHeldByAPageFileThatIsNotUtf8();
  expect(await fileActions(host).createFolder({ path: 'sub' })).toMatchObject({
    status: 201,
  });
  await host.localBrain.files.reconcile();
  writeFileSync(join(dirname(oldFolder), '.gitignore'), 'sub/\n');
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();

  expect({
    ignored: host.localBrain.project.filter.isDirExcluded('sub'),
    folders: (await topLevel(host)).filter((item) => item.startsWith('folder ')),
    oldFolder: listing(oldFolder),
  }).toEqual({
    ignored: true,
    folders: ['folder moved', 'folder sub'],
    oldFolder: ['a.md', 'b.md'],
  });
});

test('a folder made in the app inside a folder whose rename waits on a page file that is not valid UTF-8 stays in the brain and lands with the renamed folder', async () => {
  const { host, oldFolder, newFolder } = await aFolderRenameHeldByAPageFileThatIsNotUtf8();
  const files = host.localBrain.files;
  expect(await fileActions(host).createFolder({ path: 'moved/inner' })).toMatchObject({
    status: 201,
  });
  await files.reconcile();
  await files.reconcile();
  expect(await itemsIn(host, 'moved')).toContain('folder inner');

  writeFileSync(join(oldFolder, 'a.md'), PAGES['sub/a.md']);
  await files.reconcile();
  await files.reconcile();

  expect({
    inMoved: await itemsIn(host, 'moved'),
    newFolder: listing(newFolder),
    oldFolder: listing(oldFolder),
  }).toEqual({
    inMoved: ['document a', 'document b', 'folder inner'],
    newFolder: ['a.md', 'b.md', 'inner'],
    oldFolder: 'absent',
  });
});

test('a folder made in the app while it is held from disk stays in the brain and lands once the hold ends', async () => {
  const sandbox = await aSandboxWithAFolderOfPages();
  const heldPublications = new Set<string>(['fresh']);
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublications.has(relPath),
  });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const fresh = join(sandbox.folder, 'fresh');
  expect(await fileActions(host).createFolder({ path: 'fresh' })).toMatchObject({
    status: 201,
  });
  await files.reconcile();
  await files.reconcile();
  expect({ topLevel: await topLevel(host), onDisk: existsSync(fresh) }).toEqual({
    topLevel: ['folder fresh', 'folder sub'],
    onDisk: false,
  });

  heldPublications.clear();
  await files.reconcile();

  expect({ topLevel: await topLevel(host), onDisk: listing(fresh) }).toEqual({
    topLevel: ['folder fresh', 'folder sub'],
    onDisk: [],
  });
});

test('a folder renamed onto the old name of a held folder rename, after that old folder was removed by hand, stays in the brain and lands there once its own hold ends', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'top.md': '# Top\n' },
    'ok-stopped-save-old-folder-removed-',
  );
  onTestFinished(() => sandbox.close());
  const folderOnDisk = (name: string) => existsSync(join(sandbox.folder, name));
  mkdirSync(join(sandbox.folder, 'sub'));
  mkdirSync(join(sandbox.folder, 'other'));
  const heldPublications = new Set<string>();
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublications.has(relPath),
  });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  heldPublications.add('moved');
  expect(
    await fileActions(host).move({
      kind: 'folder',
      fromPath: 'sub',
      toPath: 'moved',
    }),
  ).toMatchObject({ status: 200 });
  await files.reconcile();
  rmSync(join(sandbox.folder, 'sub'), { recursive: true });
  await files.reconcile();

  heldPublications.add('sub');
  expect(
    await fileActions(host).move({
      kind: 'folder',
      fromPath: 'other',
      toPath: 'sub',
    }),
  ).toMatchObject({ status: 200 });
  await files.reconcile();
  await files.reconcile();
  expect({
    topLevel: await topLevel(host),
    other: folderOnDisk('other'),
    sub: folderOnDisk('sub'),
  }).toEqual({
    topLevel: ['document top', 'folder moved', 'folder sub'],
    other: true,
    sub: false,
  });

  heldPublications.clear();
  await reconcileNotingFolder(host, join(sandbox.folder, 'sub'));
  await reconcileNotingFolder(host, join(sandbox.folder, 'sub'));

  expect({
    topLevel: await topLevel(host),
    other: folderOnDisk('other'),
    sub: folderOnDisk('sub'),
  }).toEqual({
    topLevel: ['document top', 'folder moved', 'folder sub'],
    other: false,
    sub: true,
  });
});

test('a folder removed by hand after a save into it was cut off by OpenKnowledge stopping comes back at the next start with that page and its unsaved edit, its other pages deleted', async () => {
  const sandbox = await aSandboxWithAFolderOfPages();
  const first = await sandbox.start();
  await first.opening;
  await first.localBrain.files.reconcile();
  const folder = join(sandbox.folder, 'sub');
  const page = join(folder, 'a.md');
  const atTheStop = join(sandbox.root, 'database-at-the-stop.sqlite');
  disk.stopAt = page;
  disk.beforeStop = async () => {
    await first.localBrain.project.db.query('VACUUM INTO ?', [atTheStop]);
  };
  await writeAsAgent(first, 'sub/a', AGENT_TEXT);
  expect(disk.stopAt).toBeUndefined();
  const database = await stopLikeACrash(sandbox, first, atTheStop);
  expect(await stoppedSaveIn(database)).toEqual({
    publicationsInFlight: 1,
    unsettled: ['sub/a.md'],
  });
  rmSync(folder, { recursive: true });

  const second = await sandbox.start();
  await second.opening;
  const passes = [
    await reconcileNotingFolder(second, folder),
    await reconcileNotingFolder(second, folder),
  ];

  expect({
    ...(await folderState(second, passes, ['sub/a', 'sub/b'])),
    a: await onDisk(page),
    page: await documentContent(second, 'sub/a'),
  }).toEqual({
    afterEachPass: ['folder holds a.md', 'folder holds a.md'],
    topLevel: ['folder sub'],
    pages: { 'sub/a': 200, 'sub/b': 404 },
    heldFolders: [],
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
    settled: 'ran',
    a: AGENT_TEXT,
    page: AGENT_TEXT,
  });
});

test('a folder renamed while one of its pages was landing, just before OpenKnowledge stopped, lands under its new name at the next start once its old folder is removed by hand', async () => {
  const sandbox = await aSandboxWithAFolderOfPages();
  const first = await sandbox.start();
  await first.opening;
  await first.localBrain.files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');
  const atTheStop = join(sandbox.root, 'database-at-the-stop.sqlite');
  let renamedWhileLanding: { status: number; newFolderOnDisk: boolean } | undefined;
  disk.stopAt = join(oldFolder, 'a.md');
  disk.beforeStop = async () => {
    const { status } = await fileActions(first).move({
      kind: 'folder',
      fromPath: 'sub',
      toPath: 'moved',
    });
    renamedWhileLanding = { status, newFolderOnDisk: existsSync(newFolder) };
    await first.localBrain.project.db.query('VACUUM INTO ?', [atTheStop]);
  };
  await writeAsAgent(first, 'sub/a', AGENT_TEXT);
  expect(renamedWhileLanding).toEqual({ status: 200, newFolderOnDisk: false });
  const database = await stopLikeACrash(sandbox, first, atTheStop);
  expect(await stoppedSaveIn(database)).toEqual({
    publicationsInFlight: 1,
    unsettled: ['moved/a.md', 'moved/a.md', 'moved/b.md', 'sub/a.md'],
  });
  rmSync(oldFolder, { recursive: true, force: true });
  rmSync(newFolder, { recursive: true, force: true });

  const second = await sandbox.start();
  await second.opening;
  const passes = [
    await reconcileNotingFolder(second, oldFolder),
    await reconcileNotingFolder(second, oldFolder),
  ];

  expect({
    ...(await folderState(second, passes, [])),
    newFolder: listing(newFolder),
    a: await onDisk(join(newFolder, 'a.md')),
    page: await documentContent(second, 'moved/a'),
  }).toEqual(landedInTheRenamedFolder(passes));
});
