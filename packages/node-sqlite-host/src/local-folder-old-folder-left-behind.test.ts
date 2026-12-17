import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  documentContent,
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
  unsettledObligations,
  writeAsAgent,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const disk = vi.hoisted(() => ({
  stopAt: undefined as string | undefined,
  beforeStop: undefined as (() => void) | undefined,
  busyRemovals: new Set<string>(),
  aroundRemoval: new Map<string, { readonly before?: () => void; readonly after?: () => void }>(),
  refusedRemovals: [] as { readonly path: string; readonly code: unknown }[],
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const stopAfterLanding = (to: string): void => {
    if (disk.stopAt === undefined || to !== disk.stopAt) return;
    const beforeStop = disk.beforeStop;
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
    beforeStop?.();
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
      stopAfterLanding(to);
    },
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      const exchanged = await server.tracedExchange(from, to, exchange);
      stopAfterLanding(to);
      return exchanged;
    },
    tracedRmdirSync: (path: string) => {
      if (disk.busyRemovals.has(path))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), {
          code: 'EBUSY',
          errno: -16,
          syscall: 'rmdir',
          path,
        });
      const around = disk.aroundRemoval.get(path);
      disk.aroundRemoval.delete(path);
      around?.before?.();
      try {
        server.tracedRmdirSync(path);
      } catch (error) {
        disk.refusedRemovals.push({
          path,
          code: error instanceof Error && 'code' in error ? error.code : error,
        });
        throw error;
      }
      around?.after?.();
    },
  };
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const AGENT_TEXT = '# A\n\nAgent line.\n';
const EDITED_OUTSIDE = '# A\n\nEdited outside.\n';
const USER_NOTES = 'My own notes.\n';

async function openState(host: LocalFolderHost) {
  const db = host.localBrain.project.db;
  const conflicts = await db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  const inFlight = await db.query<{ count: number }>(
    "SELECT count(*) AS count FROM pending_op WHERE op_id = 'ok:publication:v1'",
    [],
  );
  return {
    conflicts: conflicts.rows.map(({ reason }) => reason),
    publicationsInFlight: Number(inFlight.rows[0]?.count),
  };
}

function heldWaitingOnOldFolder(holding: readonly string[]) {
  return expect.arrayContaining([
    expect.objectContaining({
      relPath: 'moved',
      reason: 'publication-failed',
      failure: {
        message: 'Folder rename conflicts with local files',
        needs: {
          kind: 'old-folder-on-disk',
          relPath: 'sub',
          holding: { names: holding, count: holding.length },
        },
      },
    }),
  ]);
}

const STILL_MOVING = 'Folder rename waits for items still moving out of its old folder';

function heldWhileItemsMove(
  relPath: string,
  holding: readonly string[],
  movingTo: readonly string[],
) {
  return expect.arrayContaining([
    expect.objectContaining({
      relPath,
      reason: 'publication-failed',
      failure: {
        code: 'FOLDER_CONTENT_MOVING',
        message: STILL_MOVING,
        waitsOn: {
          kind: 'content-moving',
          relPath: 'sub',
          holding: { names: holding, count: holding.length },
          movingTo,
        },
      },
    }),
  ]);
}

function stillMovingNaming(relPath: string, found: string): string {
  return `Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: ${relPath}/ (${STILL_MOVING}; ${found}))`;
}

function waitingWriteDetail(relPath: string, found: string): string {
  return `OpenKnowledge has not finished updating the folder ${relPath} on disk (${STILL_MOVING}): ${found}; OpenKnowledge finishes the folder on its own once it has. The edit is kept in the document. OpenKnowledge saves it to the file once that error clears. If later writes come back with the same error, tell the user which folder it is and the error. Do not repeat this write: re-read the document before editing it further.`;
}

async function heldWrite(host: LocalFolderHost, documentPath: string, content: string) {
  const { status, body } = await writeAt(host, `${documentPath}.md`, { content, mode: 'replace' });
  expect(status).toBe(200);
  return { outcome: body.outcome, saved: body.saved, nextStep: body.nextStep, detail: body.detail };
}

const PAGE_SWAP_HOLDS_A_STOPPED_SAVE = process.platform === 'darwin';

async function folderRenamedWhileAPageWaitsOnAnOutsideEdit(
  files: Readonly<Record<string, string>>,
  waiting: string,
  images: readonly string[] = [],
) {
  const sandbox = await makeFolderHostSandbox(files, 'ok-old-folder-left-behind-');
  for (const image of images) writeFileSync(join(sandbox.folder, image), PNG);
  onTestFinished(() => sandbox.close());
  onTestFinished(() => {
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
  });
  const heldIntake = new Set<string>();
  const host = await sandbox.start({ holdIntake: (relPath) => heldIntake.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const page = join(sandbox.folder, waiting);

  heldIntake.add(waiting);
  disk.stopAt = page;
  disk.beforeStop = () => writeFileSync(page, EDITED_OUTSIDE);
  expect(await writeAsAgent(host, waiting.replace(/\.md$/, ''), AGENT_TEXT)).toMatchObject({
    saved: false,
  });
  await host.localBrain.files.reconcile();
  expect(disk.stopAt).toBeUndefined();

  await moveFolder(host, 'sub', 'moved');
  const moved = await host.localBrain.files.reconcile();
  expect(await openState(host)).toEqual({ conflicts: [], publicationsInFlight: 0 });

  return {
    host,
    moved,
    oldFolder: join(sandbox.folder, 'sub'),
    newFolder: join(sandbox.folder, 'moved'),
  };
}

function withTheEditMerged(page: string) {
  expect(page).toEqual(expect.stringContaining('Agent line.'));
  expect(page).toEqual(expect.stringContaining('Edited outside.'));
  return page;
}

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  'a folder renamed while one of its pages waits on an outside edit moves whole under its new name with that edit merged into the page, leaving nothing at the old name',
  async () => {
    const { host, moved, oldFolder, newFolder } = await folderRenamedWhileAPageWaitsOnAnOutsideEdit(
      { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
      'sub/a.md',
    );
    expect(await writeAsAgent(host, 'moved/c', '# C\n')).toMatchObject({ outcome: 'applied' });
    await host.localBrain.files.reconcile();

    const page = withTheEditMerged(await documentContent(host, 'moved/a'));
    expect({
      oldFolder: listing(oldFolder),
      newFolder: listing(newFolder),
      a: await onDisk(join(newFolder, 'a.md')),
      c: await onDisk(join(newFolder, 'c.md')),
      heldFolders: moved.projection.heldFolders,
      ...(await openState(host)),
      unsettled: await unsettledObligations(host),
      settled: await settledOrRefusal(host),
    }).toEqual({
      oldFolder: 'absent',
      newFolder: ['a.md', 'b.md', 'c.md'],
      a: page,
      c: '# C\n',
      heldFolders: undefined,
      conflicts: [],
      publicationsInFlight: 0,
      unsettled: [],
      settled: 'ran',
    });
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  'a folder renamed while one of its pages waits on an outside edit moves whole, and a file the user then puts at the old name stays there in a folder of its own',
  async () => {
    const { host, oldFolder, newFolder } = await folderRenamedWhileAPageWaitsOnAnOutsideEdit(
      { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
      'sub/a.md',
    );
    const files = host.localBrain.files;
    mkdirSync(oldFolder);
    writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
    await files.reconcile();
    const last = await files.reconcile();

    const page = withTheEditMerged(await documentContent(host, 'moved/a'));
    expect({
      heldFolders: last.projection.heldFolders,
      oldFolder: listing(oldFolder),
      notes: await onDisk(join(oldFolder, 'notes.txt')),
      newFolder: listing(newFolder),
      a: await onDisk(join(newFolder, 'a.md')),
      folders: await rootFolders(host),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: undefined,
      oldFolder: ['notes.txt'],
      notes: USER_NOTES,
      newFolder: ['a.md', 'b.md'],
      a: page,
      folders: ['moved', 'sub'],
      settled: 'ran',
    });
    expect(await writeAsAgent(host, 'moved/a', '# A\n\nLater line.\n')).toMatchObject({
      outcome: 'applied',
      saved: true,
    });
    expect(await onDisk(join(newFolder, 'a.md'))).toBe('# A\n\nLater line.\n');
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  'a folder renamed while one of its pages waits on an outside edit moves whole with its image and its .openknowledge folder, and is not held',
  async () => {
    const template = '# Template\n';
    const { host, moved, oldFolder, newFolder } = await folderRenamedWhileAPageWaitsOnAnOutsideEdit(
      {
        'sub/a.md': '# A\n',
        'sub/b.md': '# B\n',
        'sub/.openknowledge/templates/t.md': template,
      },
      'sub/a.md',
      ['sub/img.png'],
    );

    withTheEditMerged(await documentContent(host, 'moved/a'));
    expect({
      heldFolders: moved.projection.heldFolders,
      oldFolder: listing(oldFolder),
      newFolder: listing(newFolder),
      template: await onDisk(join(newFolder, '.openknowledge', 'templates', 't.md')),
      settled: await settledOrRefusal(host),
    }).toEqual({
      heldFolders: undefined,
      oldFolder: 'absent',
      newFolder: ['.openknowledge', 'a.md', 'b.md', 'img.png'],
      template,
      settled: 'ran',
    });
    expect(await readFile(join(newFolder, 'img.png'))).toEqual(PNG);
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  'a page waiting on an outside edit in a child folder of a renamed folder moves whole with it into the new folder, with that edit merged, and the old folders are gone',
  async () => {
    const { host, moved, oldFolder, newFolder } = await folderRenamedWhileAPageWaitsOnAnOutsideEdit(
      { 'sub/x/a.md': '# A\n', 'sub/b.md': '# B\n' },
      'sub/x/a.md',
    );

    const page = withTheEditMerged(await documentContent(host, 'moved/x/a'));
    expect({
      oldFolder: listing(oldFolder),
      newFolder: listing(newFolder),
      newChild: listing(join(newFolder, 'x')),
      a: await onDisk(join(newFolder, 'x', 'a.md')),
      heldFolders: moved.projection.heldFolders,
      settled: await settledOrRefusal(host),
    }).toEqual({
      oldFolder: 'absent',
      newFolder: ['b.md', 'x'],
      newChild: ['a.md'],
      a: page,
      heldFolders: undefined,
      settled: 'ran',
    });
  },
);

test('a child folder whose new folder already exists empties into it once its waiting page is released, its old folder is removed, and the parent lands while the file the user left stays in the old folder', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/x/a.md': '# A\n', 'sub/x/c.md': '# C\n', 'sub/b.md': '# B\n' },
    'ok-old-folder-left-behind-',
  );
  onTestFinished(() => sandbox.close());
  const held = new Set(['moved', 'moved/x', 'moved/x/a.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  const files = host.localBrain.files;
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');
  await files.reconcile();
  await moveFolder(host, 'sub', 'moved');
  await files.reconcile();
  expect(listing(join(newFolder, 'x'))).toEqual(['c.md']);
  expect(listing(join(oldFolder, 'x'))).toEqual(['a.md']);
  writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
  await files.reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'sub']);

  held.delete('moved');
  held.delete('moved/x');
  const waiting = await files.reconcile();
  expect(waiting.projection.heldFolders).toEqual(
    heldWhileItemsMove('moved', ['x/', 'x/a.md'], ['moved', 'moved/x']),
  );

  held.delete('moved/x/a.md');
  const passesToLand = ['move a.md into moved/x', 'remove the emptied sub/x', 'land moved'].length;
  const holds: unknown[] = [];
  do holds.push((await files.reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  const itsOwn = ['x/', 'x/a.md'];
  expect(holds.slice(0, -1)).toEqual(
    holds.slice(0, -1).map(() =>
      expect.arrayContaining([
        expect.objectContaining({
          relPath: 'moved',
          failure: expect.objectContaining({
            waitsOn: expect.objectContaining({
              kind: 'content-moving',
              relPath: 'sub',
              holding: expect.objectContaining({
                names: expect.toSatisfy(
                  (names: readonly string[]) =>
                    names.length > 0 && names.every((name) => itsOwn.includes(name)),
                ),
              }),
            }),
          }),
        }),
      ]),
    ),
  );
  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    notes: await onDisk(join(oldFolder, 'notes.txt')),
    newChild: listing(join(newFolder, 'x')),
    a: await onDisk(join(newFolder, 'x', 'a.md')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.txt'],
    notes: USER_NOTES,
    newChild: ['a.md', 'c.md'],
    a: '# A\n',
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

async function folderWhosePagesMovedAheadOfIt(
  files: Readonly<Record<string, string>>,
  heldFolders: readonly string[],
) {
  const sandbox = await makeFolderHostSandbox(files, 'ok-old-folder-left-behind-');
  onTestFinished(() => sandbox.close());
  let holding = true;
  const host = await sandbox.start({
    holdPublication: (relPath) => holding && heldFolders.includes(relPath),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  await moveFolder(host, 'sub', 'moved');
  return {
    host,
    sandbox,
    oldFolder: join(sandbox.folder, 'sub'),
    newFolder: join(sandbox.folder, 'moved'),
    releaseFolders: () => {
      holding = false;
    },
  };
}

test('a folder and its child folder whose pages all moved ahead of them land under the new name once released, and their emptied old folders are removed', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/child/deep.md': '# Deep\n' },
    ['moved', 'moved/child'],
  );
  const files = host.localBrain.files;
  expect({
    oldFolder: listing(oldFolder),
    oldChild: listing(join(oldFolder, 'child')),
    newFolder: listing(newFolder),
    newChild: listing(join(newFolder, 'child')),
  }).toEqual({
    oldFolder: ['child'],
    oldChild: [],
    newFolder: ['a.md', 'child'],
    newChild: ['deep.md'],
  });

  releaseFolders();
  const released = await files.reconcile();
  expect(await writeAsAgent(host, 'moved/child/new', '# New\n')).toMatchObject({
    outcome: 'applied',
    saved: true,
  });

  expect({
    oldFolder: listing(oldFolder),
    newChild: listing(join(newFolder, 'child')),
    deep: await onDisk(join(newFolder, 'child', 'deep.md')),
    heldFolders: released.projection.heldFolders,
    settled: await settledOrRefusal(host),
  }).toEqual({
    oldFolder: 'absent',
    newChild: ['deep.md', 'new.md'],
    deep: '# Deep\n',
    heldFolders: undefined,
    settled: 'ran',
  });
});

test('a folder whose pages all moved ahead of it lands once released, and the empty folder the user made in its old folder stays there, in the folder the old folder became', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    ['moved'],
  );
  const files = host.localBrain.files;
  expect(listing(newFolder)).toEqual(['a.md', 'b.md']);
  mkdirSync(join(oldFolder, 'kept'));

  releaseFolders();
  await files.reconcile();
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders,
    oldFolder: listing(oldFolder),
    kept: listing(join(oldFolder, 'kept')),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['kept'],
    kept: [],
    newFolder: ['a.md', 'b.md'],
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

test('an emptied old folder that cannot be removed keeps the folder held with the error, and the folder lands once the old folder can be removed', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    ['moved'],
  );
  const files = host.localBrain.files;
  expect(listing(oldFolder)).toEqual([]);
  onTestFinished(() => disk.busyRemovals.clear());
  disk.busyRemovals.add(oldFolder);

  releaseFolders();
  const busy = await files.reconcile();

  expect(busy.projection.heldFolders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relPath: 'moved',
        reason: 'publication-failed',
        failure: { code: 'EBUSY', message: `EBUSY: resource busy or locked, rmdir '${oldFolder}'` },
      }),
    ]),
  );
  expect(listing(oldFolder)).toEqual([]);
  expect(await settledOrRefusal(host)).toBe(
    'Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: moved/ (EBUSY: resource busy or locked))',
  );
  expect(await writeAsAgent(host, 'moved/a', '# A\n\nWhile busy.\n')).toMatchObject({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(newFolder, 'a.md'))).toBe('# A\n\nWhile busy.\n');

  disk.busyRemovals.clear();
  const released = await files.reconcile();
  expect({
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    heldFolders: released.projection.heldFolders,
    settled: await settledOrRefusal(host),
  }).toEqual({
    oldFolder: 'absent',
    newFolder: ['a.md', 'b.md'],
    heldFolders: undefined,
    settled: 'ran',
  });
});

test('an old folder whose child folder was replaced by one the user made stays held, naming that folder and leaving it in place', async () => {
  const { host, sandbox, oldFolder, newFolder, releaseFolders } =
    await folderWhosePagesMovedAheadOfIt({ 'sub/a.md': '# A\n', 'sub/child/deep.md': '# Deep\n' }, [
      'moved',
      'moved/child',
    ]);
  const files = host.localBrain.files;
  expect(listing(join(newFolder, 'child'))).toEqual(['deep.md']);
  renameSync(join(oldFolder, 'child'), join(sandbox.root, 'child-kept-aside'));
  mkdirSync(join(oldFolder, 'child'));

  releaseFolders();
  await files.reconcile();
  const last = await files.reconcile();

  expect(last.projection.heldFolders).toEqual(heldWaitingOnOldFolder(['child/']));
  expect({
    oldFolder: listing(oldFolder),
    oldChild: listing(join(oldFolder, 'child')),
    newChild: listing(join(newFolder, 'child')),
  }).toEqual({ oldFolder: ['child'], oldChild: [], newChild: ['deep.md'] });
});

test('a folder made in the app with the name of the old folder keeps its directory on disk once the pages of the renamed folder have all moved', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    ['moved'],
  );
  const files = host.localBrain.files;
  const created = await fileActions(host).createFolder({ path: 'sub' });
  expect(created.status, JSON.stringify(created.body)).toBe(201);

  releaseFolders();
  await files.reconcile();
  await files.reconcile();

  expect({
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
  }).toEqual({ oldFolder: [], newFolder: ['a.md', 'b.md'], folders: ['moved', 'sub'] });
});

test('an empty folder the user put at the old folder path in place of the one OpenKnowledge made is kept, and the renamed folder stays held', async () => {
  const { host, sandbox, oldFolder, newFolder, releaseFolders } =
    await folderWhosePagesMovedAheadOfIt({ 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' }, ['moved']);
  const files = host.localBrain.files;
  renameSync(oldFolder, join(sandbox.root, 'sub-kept-aside'));
  mkdirSync(oldFolder);

  releaseFolders();
  await files.reconcile();
  const last = await files.reconcile();

  expect(last.projection.heldFolders?.map(({ relPath }) => relPath)).toContain('moved');
  expect({ oldFolder: listing(oldFolder), newFolder: listing(newFolder) }).toEqual({
    oldFolder: [],
    newFolder: ['a.md', 'b.md'],
  });
});

test('a file that file sync leaves out, landing in the emptied old folder just before OpenKnowledge removes it, keeps the folder held, naming that file, rather than reporting a write error', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    ['moved'],
  );
  const files = host.localBrain.files;
  const warn = vi.spyOn(getLogger('local-projector'), 'warn');
  onTestFinished(() => warn.mockRestore());
  onTestFinished(() => disk.aroundRemoval.clear());
  disk.aroundRemoval.set(oldFolder, {
    before: () => writeFileSync(join(oldFolder, '.DS_Store'), USER_NOTES),
  });

  onTestFinished(() => {
    disk.refusedRemovals.length = 0;
  });

  releaseFolders();
  const raced = await files.reconcile();

  expect(disk.refusedRemovals).toEqual([{ path: oldFolder, code: 'ENOTEMPTY' }]);
  expect(raced.projection.heldFolders).toEqual(heldWaitingOnOldFolder(['.DS_Store']));
  expect({
    oldFolder: listing(oldFolder),
    late: await onDisk(join(oldFolder, '.DS_Store')),
    newFolder: listing(newFolder),
  }).toEqual({ oldFolder: ['.DS_Store'], late: USER_NOTES, newFolder: ['a.md', 'b.md'] });
  expect(
    warn.mock.calls
      .map(([fields]) => fields)
      .filter((fields) => (fields as { relPath?: string }).relPath === 'moved'),
  ).toEqual([expect.objectContaining({ code: undefined })]);
});

test('a file the user saves in the emptied old folder just before OpenKnowledge removes it is kept there, in the folder the old folder became, and the renamed folder lands', async () => {
  const { host, oldFolder, newFolder, releaseFolders } = await folderWhosePagesMovedAheadOfIt(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    ['moved'],
  );
  const files = host.localBrain.files;
  const warn = vi.spyOn(getLogger('local-projector'), 'warn');
  onTestFinished(() => warn.mockRestore());
  onTestFinished(() => disk.aroundRemoval.clear());
  onTestFinished(() => {
    disk.refusedRemovals.length = 0;
  });
  disk.aroundRemoval.set(oldFolder, {
    before: () => writeFileSync(join(oldFolder, 'late.txt'), USER_NOTES),
  });
  const passesToLand = ['meet the removal race', 'take late.txt in'].length;

  releaseFolders();
  const holds: unknown[] = [];
  do holds.push((await files.reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  expect(disk.refusedRemovals).toEqual([{ path: oldFolder, code: 'ENOTEMPTY' }]);
  expect(holds.slice(0, -1)).toEqual(
    holds.slice(0, -1).map(() => heldWaitingOnOldFolder(['late.txt'])),
  );
  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    late: await onDisk(join(oldFolder, 'late.txt')),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['late.txt'],
    late: USER_NOTES,
    newFolder: ['a.md', 'b.md'],
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
  expect(
    warn.mock.calls
      .map(([fields]) => fields)
      .filter((fields) => (fields as { relPath?: string }).relPath === 'moved'),
  ).toEqual([expect.objectContaining({ code: undefined })]);
});

test('an old folder replaced by the user while OpenKnowledge empties it is kept, and the renamed folder stays held', async () => {
  const { host, sandbox, oldFolder, newFolder, releaseFolders } =
    await folderWhosePagesMovedAheadOfIt({ 'sub/a.md': '# A\n', 'sub/child/deep.md': '# Deep\n' }, [
      'moved',
      'moved/child',
    ]);
  const files = host.localBrain.files;
  expect(listing(join(oldFolder, 'child'))).toEqual([]);
  onTestFinished(() => disk.aroundRemoval.clear());
  disk.aroundRemoval.set(join(oldFolder, 'child'), {
    after: () => {
      renameSync(oldFolder, join(sandbox.root, 'sub-kept-aside'));
      mkdirSync(oldFolder);
    },
  });

  releaseFolders();
  const raced = await files.reconcile();

  expect(raced.projection.heldFolders?.map(({ relPath }) => relPath)).toContain('moved');
  expect({
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    newChild: listing(join(newFolder, 'child')),
  }).toEqual({ oldFolder: [], newFolder: ['a.md', 'child'], newChild: ['deep.md'] });
});

test('a child folder of the emptied old folder swapped for a link while OpenKnowledge removes the old folder keeps the folder held, naming the link, and the folder lands once the link is gone', async () => {
  const { host, sandbox, oldFolder, newFolder, releaseFolders } =
    await folderWhosePagesMovedAheadOfIt(
      { 'sub/a.md': '# A\n', 'sub/one/x.md': '# X\n', 'sub/two/y.md': '# Y\n' },
      ['moved', 'moved/one', 'moved/two'],
    );
  const files = host.localBrain.files;
  expect(listing(oldFolder)).toEqual(['one', 'two']);
  const swapForALink = (name: string) => () => {
    const kept = join(sandbox.root, `${name}-kept-aside`);
    renameSync(join(oldFolder, name), kept);
    symlinkSync(kept, join(oldFolder, name));
  };
  onTestFinished(() => disk.aroundRemoval.clear());
  disk.aroundRemoval.set(join(oldFolder, 'one'), { before: swapForALink('two') });
  disk.aroundRemoval.set(join(oldFolder, 'two'), { before: swapForALink('one') });
  const hostError = vi.spyOn(getLogger('local-folder-host'), 'error');
  onTestFinished(() => hostError.mockRestore());

  releaseFolders();
  const raced = await files.reconcile();
  expect(hostError.mock.calls.filter(([, message]) => message === 'Local filesync failed')).toEqual(
    [],
  );

  const [link, ...more] = readdirSync(oldFolder);
  expect({ more, isLink: lstatSync(join(oldFolder, link ?? '')).isSymbolicLink() }).toEqual({
    more: [],
    isLink: true,
  });
  expect(raced.projection.heldFolders).toEqual(heldWaitingOnOldFolder([link ?? '']));
  expect(listing(join(sandbox.root, `${link}-kept-aside`))).toEqual([]);

  rmSync(join(oldFolder, link ?? ''));
  const landed = await files.reconcile();

  expect({
    heldFolders: landed.projection.heldFolders,
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: 'absent',
    newFolder: ['a.md', 'one', 'two'],
    settled: 'ran',
  });
});

async function folderLandedBesideAUserFileInItsOldFolder() {
  const ahead = await folderWhosePagesMovedAheadOfIt({ 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' }, [
    'moved',
  ]);
  writeFileSync(join(ahead.oldFolder, 'notes.txt'), USER_NOTES);
  ahead.releaseFolders();
  const landed = await ahead.host.localBrain.files.reconcile();
  expect({
    heldFolders: landed.projection.heldFolders,
    oldFolder: listing(ahead.oldFolder),
    folders: await rootFolders(ahead.host),
  }).toEqual({ heldFolders: undefined, oldFolder: ['notes.txt'], folders: ['moved', 'sub'] });
  return ahead;
}

test.each([
  ['renamed to other', 'other'],
  ['moved into the renamed folder', 'moved/inner'],
])(
  'the folder a user file made at the old folder path, %s in the app, takes the file along and leaves no old folder behind, while the renamed folder keeps its own',
  async (_, toPath) => {
    const { host, sandbox, oldFolder, newFolder } =
      await folderLandedBesideAUserFileInItsOldFolder();
    const files = host.localBrain.files;
    await moveFolder(host, 'sub', toPath);

    await files.reconcile();
    const last = await files.reconcile();

    expect({
      oldFolder: listing(oldFolder),
      newFolder: listing(newFolder),
      notes: await onDisk(join(sandbox.folder, toPath, 'notes.txt')),
      heldFolders: last.projection.heldFolders,
      settled: await settledOrRefusal(host),
    }).toEqual({
      oldFolder: 'absent',
      newFolder: toPath === 'other' ? ['a.md', 'b.md'] : ['a.md', 'b.md', 'inner'],
      notes: USER_NOTES,
      heldFolders: undefined,
      settled: 'ran',
    });
  },
);

const EDITED_NOTES = 'My own notes, edited.\n';

interface AheadFolders {
  readonly host: LocalFolderHost;
  readonly sandbox: { readonly folder: string };
  readonly oldFolder: string;
  readonly newFolder: string;
}

async function oldFolderTakenOverByAUserFile() {
  const ahead = await folderWhosePagesMovedAheadOfIt({ 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' }, [
    'moved',
  ]);
  writeFileSync(join(ahead.oldFolder, 'notes.txt'), USER_NOTES);
  await ahead.host.localBrain.files.reconcile();
  expect(await rootFolders(ahead.host)).toEqual(['moved', 'sub']);
  return ahead;
}

test.each([
  [
    'edited there',
    ({ oldFolder }: AheadFolders) => writeFileSync(join(oldFolder, 'notes.txt'), EDITED_NOTES),
    {
      oldFolder: ['notes.txt'],
      newFolder: ['a.md', 'b.md'],
      kept: ['sub/notes.txt', EDITED_NOTES],
    },
  ],
  [
    'renamed there',
    ({ oldFolder }: AheadFolders) =>
      renameSync(join(oldFolder, 'notes.txt'), join(oldFolder, 'kept.txt')),
    { oldFolder: ['kept.txt'], newFolder: ['a.md', 'b.md'], kept: ['sub/kept.txt', USER_NOTES] },
  ],
  [
    'deleted',
    ({ oldFolder }: AheadFolders) => rmSync(join(oldFolder, 'notes.txt')),
    { oldFolder: [], newFolder: ['a.md', 'b.md'], kept: undefined },
  ],
  [
    'moved into the renamed folder',
    ({ oldFolder, newFolder }: AheadFolders) =>
      renameSync(join(oldFolder, 'notes.txt'), join(newFolder, 'notes.txt')),
    {
      oldFolder: [],
      newFolder: ['a.md', 'b.md', 'notes.txt'],
      kept: ['moved/notes.txt', USER_NOTES],
    },
  ],
])(
  'a file the user put in the old folder of a waiting renamed folder, then %s on disk, lets the renamed folder land without anyone deleting a folder',
  async (_, change, expected) => {
    const ahead = await oldFolderTakenOverByAUserFile();
    const files = ahead.host.localBrain.files;
    change(ahead);
    await files.reconcile();

    ahead.releaseFolders();
    await files.reconcile();
    const last = await files.reconcile();

    expect({
      heldFolders: last.projection.heldFolders,
      oldFolder: listing(ahead.oldFolder),
      newFolder: listing(ahead.newFolder),
      kept:
        expected.kept === undefined
          ? undefined
          : [expected.kept[0], await onDisk(join(ahead.sandbox.folder, expected.kept[0] ?? ''))],
      folders: await rootFolders(ahead.host),
      settled: await settledOrRefusal(ahead.host),
    }).toEqual({
      heldFolders: undefined,
      oldFolder: expected.oldFolder,
      newFolder: expected.newFolder,
      kept: expected.kept,
      folders: ['moved', 'sub'],
      settled: 'ran',
    });
  },
);

test.each([
  [
    'deleted in the app',
    async ({ host }: AheadFolders) => {
      const deleted = await fileActions(host).delete({ kind: 'folder', path: 'sub' });
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    },
    { trashed: ['sub'], topNotes: null },
  ],
  [
    'removed by hand',
    ({ oldFolder }: AheadFolders) => rmSync(oldFolder, { recursive: true }),
    { trashed: ['sub'], topNotes: null },
  ],
  [
    'emptied by moving the file out on disk and then deleted in the app',
    async ({ host, sandbox, oldFolder }: AheadFolders) => {
      renameSync(join(oldFolder, 'notes.txt'), join(sandbox.folder, 'notes.txt'));
      await host.localBrain.files.reconcile();
      const deleted = await fileActions(host).delete({ kind: 'folder', path: 'sub' });
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    },
    { trashed: ['sub'], topNotes: USER_NOTES },
  ],
])(
  'the old folder a user file made, %s while the renamed folder waits, is gone and the renamed folder lands',
  async (_, change, expected) => {
    const ahead = await oldFolderTakenOverByAUserFile();
    const files = ahead.host.localBrain.files;
    await change(ahead);
    await files.reconcile();

    ahead.releaseFolders();
    await files.reconcile();
    const last = await files.reconcile();

    expect({
      heldFolders: last.projection.heldFolders,
      oldFolder: listing(ahead.oldFolder),
      newFolder: listing(ahead.newFolder),
      topNotes: await onDisk(join(ahead.sandbox.folder, 'notes.txt')),
      trashed: await trashedPaths(ahead.host),
      folders: await rootFolders(ahead.host),
      settled: await settledOrRefusal(ahead.host),
    }).toEqual({
      heldFolders: undefined,
      oldFolder: 'absent',
      newFolder: ['a.md', 'b.md'],
      topNotes: expected.topNotes,
      trashed: expected.trashed,
      folders: ['moved'],
      settled: 'ran',
    });
  },
);

async function oldFolderSharedWithAPageThatCannotMoveYet() {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n', 'sub/c.md': '# C\n' },
    'ok-old-folder-left-behind-',
  );
  onTestFinished(() => sandbox.close());
  const held = new Set(['moved', 'moved/c.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  await moveFolder(host, 'sub', 'moved');
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
  await files.reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'sub']);
  held.delete('moved');
  const taken = await files.reconcile();
  return {
    host,
    sandbox,
    oldFolder,
    newFolder: join(sandbox.folder, 'moved'),
    taken,
    releasePage: () => held.delete('moved/c.md'),
  };
}

test('a renamed folder whose own page still waits in an old folder a user file made into another folder stays held naming only that page, while the other folder writes its new pages to disk', async () => {
  const { host, oldFolder, newFolder, taken, releasePage } =
    await oldFolderSharedWithAPageThatCannotMoveYet();
  const files = host.localBrain.files;

  expect(await writeAsAgent(host, 'sub/fresh', '# Fresh\n')).toEqual({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(oldFolder, 'fresh.md'))).toBe('# Fresh\n');
  expect(taken.projection.heldFolders).toEqual(heldWhileItemsMove('moved', ['c.md'], ['moved']));
  expect(taken.projection.heldFolders?.map(({ relPath }) => relPath)).toEqual(['moved']);
  const found = 'c.md in sub is still moving to moved';
  expect(await settledOrRefusal(host)).toBe(stillMovingNaming('moved', found));
  expect(await heldWrite(host, 'moved/later', '# Later\n')).toEqual({
    outcome: 'projection_held',
    saved: false,
    nextStep: 're_read',
    detail: waitingWriteDetail('moved', found),
  });

  releasePage();
  await files.reconcile();
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders,
    oldFolder: listing(oldFolder),
    notes: await onDisk(join(oldFolder, 'notes.txt')),
    newFolder: listing(newFolder),
    c: await onDisk(join(newFolder, 'c.md')),
    later: await onDisk(join(newFolder, 'later.md')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['fresh.md', 'notes.txt'],
    notes: USER_NOTES,
    newFolder: ['a.md', 'b.md', 'c.md', 'later.md'],
    c: '# C\n',
    later: '# Later\n',
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

test('a renamed folder waiting on its own page in an old folder a user file made still answers writes under it as waiting on that page once the page stops in a conflict while moving, and the conflict is what the settle names', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    'ok-old-folder-left-behind-',
  );
  onTestFinished(() => sandbox.close());
  onTestFinished(() => {
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
  });
  const held = new Set(['moved', 'moved/a.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  await moveFolder(host, 'sub', 'moved');
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');
  writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
  await files.reconcile();
  held.delete('moved');
  expect((await files.reconcile()).projection.heldFolders).toEqual(
    heldWhileItemsMove('moved', ['a.md'], ['moved']),
  );
  expect(await writeAsAgent(host, 'moved/a', AGENT_TEXT)).toMatchObject({ saved: false });

  disk.stopAt = join(newFolder, 'a.md');
  disk.beforeStop = () => writeFileSync(join(newFolder, 'a.md'), EDITED_OUTSIDE);
  held.delete('moved/a.md');
  await files.reconcile();
  expect(disk.stopAt).toBeUndefined();
  await files.reconcile();
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders,
    ...(await openState(host)),
    oldFolder: listing(oldFolder),
    oldPage: await onDisk(join(oldFolder, 'a.md')),
    newFolder: listing(newFolder),
    newPage: await onDisk(join(newFolder, 'a.md')),
    settled: await settledOrRefusal(host),
    later: await heldWrite(host, 'moved/later', '# Later\n'),
  }).toEqual({
    heldFolders: undefined,
    conflicts: ['destination-recreated', 'publication-destination-changed'],
    publicationsInFlight: 1,
    oldFolder: ['a.md', 'notes.txt'],
    oldPage: '# A\n',
    newFolder: ['a.md', 'b.md'],
    newPage: EDITED_OUTSIDE,
    settled: 'Local files have unresolved changes (conflicting docs: moved/a.md, moved/a.md)',
    later: {
      outcome: 'projection_held',
      saved: false,
      nextStep: 're_read',
      detail: waitingWriteDetail('moved', 'a.md in sub is still moving to moved'),
    },
  });
});

test('the folder a user file made, renamed in the app while a page of the renamed folder still waits in it, waits naming that page and lands once the page has moved', async () => {
  const { host, sandbox, oldFolder, newFolder, releasePage } =
    await oldFolderSharedWithAPageThatCannotMoveYet();
  const files = host.localBrain.files;
  const mine = join(sandbox.folder, 'mine');
  await moveFolder(host, 'sub', 'mine');

  const waiting = await files.reconcile();

  expect(waiting.projection.heldFolders).toEqual(heldWhileItemsMove('mine', ['c.md'], ['moved']));
  expect({ oldFolder: listing(oldFolder), mine: listing(mine) }).toEqual({
    oldFolder: ['c.md'],
    mine: ['notes.txt'],
  });
  expect(await heldWrite(host, 'mine/later', '# Later\n')).toEqual({
    outcome: 'projection_held',
    saved: false,
    nextStep: 're_read',
    detail: waitingWriteDetail('mine', 'c.md in sub is still moving to moved'),
  });

  releasePage();
  await files.reconcile();
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders,
    oldFolder: listing(oldFolder),
    mine: listing(mine),
    notes: await onDisk(join(mine, 'notes.txt')),
    later: await onDisk(join(mine, 'later.md')),
    newFolder: listing(newFolder),
    c: await onDisk(join(newFolder, 'c.md')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: 'absent',
    mine: ['later.md', 'notes.txt'],
    notes: USER_NOTES,
    later: '# Later\n',
    newFolder: ['a.md', 'b.md', 'c.md'],
    c: '# C\n',
    folders: ['mine', 'moved'],
    settled: 'ran',
  });
});

test('a page moved in the app from the top of the brain into the folder a user file made, while that folder waits on a page of the renamed folder, stays at the top on disk while the user file moves ahead, and moves in once the folder lands', async () => {
  const { host, sandbox, oldFolder, newFolder, releasePage } =
    await oldFolderSharedWithAPageThatCannotMoveYet();
  const files = host.localBrain.files;
  const top = join(sandbox.folder, 'top.md');
  writeFileSync(top, '# Top\n');
  await files.reconcile();
  const mine = join(sandbox.folder, 'mine');
  await moveFolder(host, 'sub', 'mine');
  expect(await movePage(host, 'top.md', 'mine/top.md')).toBe(200);

  const waiting = await files.reconcile();

  expect({
    heldFolders: waiting.projection.heldFolders,
    top: await onDisk(top),
    oldFolder: listing(oldFolder),
    mine: listing(mine),
  }).toEqual({
    heldFolders: heldWhileItemsMove('mine', ['c.md'], ['moved']),
    top: '# Top\n',
    oldFolder: ['c.md'],
    mine: ['notes.txt'],
  });

  releasePage();
  const passesToLand = ['move c.md', 'land mine with top.md'].length + 1;
  const holds: unknown[] = [];
  do holds.push((await files.reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  expect({
    heldFolders: holds.at(-1),
    top: await onDisk(top),
    oldFolder: listing(oldFolder),
    mine: listing(mine),
    moved: await onDisk(join(mine, 'top.md')),
    newFolder: listing(newFolder),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    top: null,
    oldFolder: 'absent',
    mine: ['notes.txt', 'top.md'],
    moved: '# Top\n',
    newFolder: ['a.md', 'b.md', 'c.md'],
    folders: ['mine', 'moved'],
    settled: 'ran',
  });
});

test('deleting the folder a user file made while a page of the renamed folder still waits in it is refused with nothing deleted, naming that page, and works once the page has moved', async () => {
  const { host, oldFolder, newFolder, releasePage } =
    await oldFolderSharedWithAPageThatCannotMoveYet();
  const files = host.localBrain.files;
  const before = listing(oldFolder);
  expect(before).toEqual(['c.md', 'notes.txt']);

  const refused = await fileActions(host).delete({ kind: 'folder', path: 'sub' });

  expect(refused).toMatchObject({
    status: 409,
    body: {
      code: 'CONCURRENT_OPERATION',
      message:
        'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder sub to the trash, since c.md in it is still moving to moved. Delete sub again once it has.',
      data: {
        stillMoving: {
          folder: 'sub',
          items: [{ path: 'c.md', movingTo: 'moved' }],
          total: 1,
        },
      },
    },
  });
  expect({
    trashed: await trashedPaths(host),
    oldFolder: listing(oldFolder),
    notes: await onDisk(join(oldFolder, 'notes.txt')),
    folders: await rootFolders(host),
  }).toEqual({
    trashed: [],
    oldFolder: before,
    notes: USER_NOTES,
    folders: ['moved', 'sub'],
  });

  releasePage();
  const passesToLand = ['move c.md into moved', 'land moved'].length;
  const holds: unknown[] = [];
  do holds.push((await files.reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);
  expect({ heldFolders: holds.at(-1), oldFolder: listing(oldFolder) }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.txt'],
  });

  const notesId = await documentIdOf(host, 'sub/notes.txt');
  const deleted = await fileActions(host).delete({
    kind: 'folder',
    path: 'sub',
    includeDeleted: true,
  });
  expect(deleted, JSON.stringify(deleted.body)).toMatchObject({
    status: 200,
    body: { folder: { path: 'sub' }, deleted: [{ kind: 'document', documentId: notesId }] },
  });
  const last = await files.reconcile();

  expect({
    heldFolders: last.projection.heldFolders,
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    c: await onDisk(join(newFolder, 'c.md')),
    trashed: await trashedPaths(host),
    folders: await rootFolders(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: 'absent',
    newFolder: ['a.md', 'b.md', 'c.md'],
    c: '# C\n',
    trashed: ['sub'],
    folders: ['moved'],
  });
});

async function oldFolderSharedWithItemsThatCannotMoveYet(
  files: Readonly<Record<string, string>>,
  held: readonly string[],
  images: readonly string[],
) {
  const sandbox = await makeFolderHostSandbox(files, 'ok-old-folder-left-behind-');
  onTestFinished(() => sandbox.close());
  const oldFolder = join(sandbox.folder, 'sub');
  for (const image of images) writeFileSync(join(oldFolder, image), PNG);
  const holding = new Set(['moved', ...held]);
  const host = await sandbox.start({ holdPublication: (relPath) => holding.has(relPath) });
  await host.opening;
  const reconcile = host.localBrain.files.reconcile.bind(host.localBrain.files);
  await reconcile();
  await moveFolder(host, 'sub', 'moved');
  await reconcile();
  writeFileSync(join(oldFolder, 'notes.txt'), USER_NOTES);
  await reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'sub']);
  holding.delete('moved');
  return {
    host,
    reconcile,
    oldFolder,
    newFolder: join(sandbox.folder, 'moved'),
    hold: (relPath: string) => holding.add(relPath),
    releaseAll: () => holding.clear(),
  };
}

test('an image of the renamed folder still waiting in an old folder a user file made into another folder keeps the renamed folder waiting naming it, and deleting that other folder is refused naming it, until the image has moved', async () => {
  const { host, reconcile, oldFolder, newFolder, releaseAll } =
    await oldFolderSharedWithItemsThatCannotMoveYet(
      { 'sub/a.md': '# A\n' },
      ['moved/img.png'],
      ['img.png'],
    );

  const waiting = await reconcile();

  expect(waiting.projection.heldFolders).toEqual(
    heldWhileItemsMove('moved', ['img.png'], ['moved']),
  );
  expect({ oldFolder: listing(oldFolder), newFolder: listing(newFolder) }).toEqual({
    oldFolder: ['img.png', 'notes.txt'],
    newFolder: ['a.md'],
  });
  const refused = await fileActions(host).delete({ kind: 'folder', path: 'sub' });
  expect(refused).toMatchObject({
    status: 409,
    body: {
      code: 'CONCURRENT_OPERATION',
      message:
        'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder sub to the trash, since img.png in it is still moving to moved. Delete sub again once it has.',
      data: {
        stillMoving: {
          folder: 'sub',
          items: [{ path: 'img.png', movingTo: 'moved' }],
          total: 1,
        },
      },
    },
  });
  expect({
    trashed: await trashedPaths(host),
    oldFolder: listing(oldFolder),
    image: await readFile(join(oldFolder, 'img.png')),
  }).toEqual({ trashed: [], oldFolder: ['img.png', 'notes.txt'], image: PNG });

  releaseAll();
  const passesToLand = ['move img.png into moved', 'land moved'].length;
  const holds: unknown[] = [];
  do holds.push((await reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    image: await readFile(join(newFolder, 'img.png')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.txt'],
    newFolder: ['a.md', 'img.png'],
    image: PNG,
    folders: ['moved', 'sub'],
    settled: 'ran',
  });
});

test('deleting the folder a user file made while a child folder of the renamed folder still waits in it is refused naming that child folder and its page and the folders they are moving to, and works once they have moved', async () => {
  const { host, reconcile, oldFolder, newFolder, releaseAll } =
    await oldFolderSharedWithItemsThatCannotMoveYet(
      { 'sub/x/a.md': '# A\n', 'sub/b.md': '# B\n' },
      ['moved/x', 'moved/x/a.md'],
      [],
    );

  const waiting = await reconcile();

  expect(waiting.projection.heldFolders).toEqual(
    heldWhileItemsMove('moved', ['x/', 'x/a.md'], ['moved', 'moved/x']),
  );
  const refused = await fileActions(host).delete({ kind: 'folder', path: 'sub' });
  expect(refused).toMatchObject({
    status: 409,
    body: {
      code: 'CONCURRENT_OPERATION',
      message:
        'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder sub to the trash, since x/ and x/a.md in it are still moving to moved and moved/x. Delete sub again once they have.',
      data: {
        stillMoving: {
          folder: 'sub',
          items: [
            { path: 'x/', movingTo: 'moved' },
            { path: 'x/a.md', movingTo: 'moved/x' },
          ],
          total: 2,
        },
      },
    },
  });
  expect({
    trashed: await trashedPaths(host),
    oldFolder: listing(oldFolder),
    child: listing(join(oldFolder, 'x')),
  }).toEqual({ trashed: [], oldFolder: ['notes.txt', 'x'], child: ['a.md'] });

  releaseAll();
  const passesToLand = ['move a.md', 'remove the emptied sub/x', 'land moved'].length;
  const holds: unknown[] = [];
  do holds.push((await reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);
  expect({ heldFolders: holds.at(-1), oldFolder: listing(oldFolder) }).toEqual({
    heldFolders: undefined,
    oldFolder: ['notes.txt'],
  });

  const notesId = await documentIdOf(host, 'sub/notes.txt');
  const deleted = await fileActions(host).delete({
    kind: 'folder',
    path: 'sub',
    includeDeleted: true,
  });
  expect(deleted, JSON.stringify(deleted.body)).toMatchObject({
    status: 200,
    body: { folder: { path: 'sub' }, deleted: [{ kind: 'document', documentId: notesId }] },
  });
  await reconcile();

  expect({
    oldFolder: listing(oldFolder),
    newFolder: listing(newFolder),
    child: listing(join(newFolder, 'x')),
    trashed: await trashedPaths(host),
    folders: await rootFolders(host),
  }).toEqual({
    oldFolder: 'absent',
    newFolder: ['b.md', 'x'],
    child: ['a.md'],
    trashed: ['sub'],
    folders: ['moved'],
  });
});

test('the folder a user file made, renamed in the app while a child folder of the renamed folder still waits in it, lands once that child folder and its page have moved', async () => {
  const { host, reconcile, oldFolder, newFolder, releaseAll } =
    await oldFolderSharedWithItemsThatCannotMoveYet(
      { 'sub/x/a.md': '# A\n', 'sub/b.md': '# B\n' },
      ['moved/img.png', 'moved/x', 'moved/x/a.md'],
      ['img.png'],
    );
  await reconcile();
  const mine = join(oldFolder, '..', 'mine');
  await moveFolder(host, 'sub', 'mine');

  const waiting = await reconcile();

  expect(waiting.projection.heldFolders).toEqual(
    heldWhileItemsMove('mine', ['img.png', 'x/', 'x/a.md'], ['moved', 'moved/x']),
  );

  releaseAll();
  const passesToLand = ['move img.png and x with a.md', 'land mine'].length + 1;
  const holds: unknown[] = [];
  do holds.push((await reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    mine: listing(mine),
    newFolder: listing(newFolder),
    child: listing(join(newFolder, 'x')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: 'absent',
    mine: ['notes.txt'],
    newFolder: ['b.md', 'img.png', 'x'],
    child: ['a.md'],
    folders: ['mine', 'moved'],
    settled: 'ran',
  });
});

test.each([
  ['runs', false],
  ['is itself held', true],
])(
  'a child folder of the renamed folder, moved again in the app to the top of the brain while the folder a user file made waits on it and that folder %s, reaches its new place on the next pass, and the waiting folder lands',
  async (_, waitingFolderHeld) => {
    const { host, reconcile, oldFolder, newFolder, hold, releaseAll } =
      await oldFolderSharedWithItemsThatCannotMoveYet(
        { 'sub/x/a.md': '# A\n', 'sub/b.md': '# B\n' },
        ['moved/x', 'moved/x/a.md'],
        [],
      );
    await reconcile();
    const mine = join(oldFolder, '..', 'mine');
    const top = join(oldFolder, '..', 'zebra');
    await moveFolder(host, 'sub', 'mine');
    expect((await reconcile()).projection.heldFolders).toEqual(
      heldWhileItemsMove('mine', ['x/', 'x/a.md'], ['moved', 'moved/x']),
    );
    if (waitingFolderHeld) hold('mine');

    await moveFolder(host, 'moved/x', 'zebra');
    await reconcile();
    const nextPass = { top: listing(top), child: listing(join(oldFolder, 'x')) };
    releaseAll();
    const passesToLand = ['move x with a.md', 'land mine'].length + 1;
    const holds: unknown[] = [];
    do holds.push((await reconcile()).projection.heldFolders);
    while (holds.at(-1) !== undefined && holds.length < passesToLand);

    expect({
      nextPass,
      heldFolders: holds.at(-1),
      oldFolder: listing(oldFolder),
      mine: listing(mine),
      top: listing(top),
      newFolder: listing(newFolder),
      folders: await rootFolders(host),
      settled: await settledOrRefusal(host),
    }).toEqual({
      nextPass: { top: ['a.md'], child: 'absent' },
      heldFolders: undefined,
      oldFolder: 'absent',
      mine: ['notes.txt'],
      top: ['a.md'],
      newFolder: ['b.md'],
      folders: ['mine', 'moved', 'zebra'],
      settled: 'ran',
    });
  },
);

test('the folder a user file made, emptied on disk and then renamed in the app while a child folder of the renamed folder still waits in it, lands once that child folder has moved', async () => {
  const { host, reconcile, oldFolder, newFolder, releaseAll } =
    await oldFolderSharedWithItemsThatCannotMoveYet(
      { 'sub/x/a.md': '# A\n', 'sub/b.md': '# B\n' },
      ['moved/img.png', 'moved/x', 'moved/x/a.md'],
      ['img.png'],
    );
  await reconcile();
  rmSync(join(oldFolder, 'notes.txt'));
  await reconcile();
  expect(await rootFolders(host)).toEqual(['moved', 'sub']);
  const mine = join(oldFolder, '..', 'mine');
  await moveFolder(host, 'sub', 'mine');

  const waiting = await reconcile();

  expect({
    heldFolders: waiting.projection.heldFolders,
    oldFolder: listing(oldFolder),
    mine: listing(mine),
  }).toEqual({
    heldFolders: heldWhileItemsMove('mine', ['img.png', 'x/', 'x/a.md'], ['moved', 'moved/x']),
    oldFolder: ['img.png', 'x'],
    mine: 'absent',
  });

  releaseAll();
  const passesToLand = ['move img.png and x with a.md', 'land mine'].length + 1;
  const holds: unknown[] = [];
  do holds.push((await reconcile()).projection.heldFolders);
  while (holds.at(-1) !== undefined && holds.length < passesToLand);

  expect({
    heldFolders: holds.at(-1),
    oldFolder: listing(oldFolder),
    mine: listing(mine),
    newFolder: listing(newFolder),
    child: listing(join(newFolder, 'x')),
    folders: await rootFolders(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    heldFolders: undefined,
    oldFolder: 'absent',
    mine: [],
    newFolder: ['b.md', 'img.png', 'x'],
    child: ['a.md'],
    folders: ['mine', 'moved'],
    settled: 'ran',
  });
});
