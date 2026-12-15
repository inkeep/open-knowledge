import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CustodyStore,
  daemonFsAdapter,
  PUBLICATION_OP_ID,
  publicationArtifactPath,
} from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  createBrainStorageProviders as createProjectStorageProviders,
  type BrainStorageBundle as ProjectStorageBundle,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { afterEach, beforeEach, expect, type Mock, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { isPublicationArtifactOf } from '../../daemon/src/publication-artifact.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalAssetLane } from './asset-lane.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { LocalFileSync, type LocalFileSyncPass, type LocalNamespaceChange } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector, type ProjectionPass } from './projector.ts';

const statx = vi.hoisted(() => ({ refused: false }));

const directoryStats = vi.hoisted(
  () => new Map<string, { ctimeNs: bigint; birthtimeNs?: bigint; ino?: bigint }>(),
);

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const asLibuvReportsWithoutStatx = <Stat>(stat: Stat): Stat => {
    if (statx.refused && stat instanceof Object && 'ctimeNs' in stat && 'ctimeMs' in stat)
      Object.assign(stat, { birthtimeNs: stat.ctimeNs, birthtimeMs: stat.ctimeMs });
    return stat;
  };
  return {
    ...fs,
    lstatSync: ((...args: unknown[]) => {
      const stat = Reflect.apply(fs.lstatSync, fs, args);
      const fields = typeof args[0] === 'string' && directoryStats.get(args[0]);
      if (fields && stat && 'ctimeNs' in stat) Object.assign(stat, fields);
      return asLibuvReportsWithoutStatx(stat);
    }) as typeof fs.lstatSync,
    statSync: ((...args: unknown[]) =>
      asLibuvReportsWithoutStatx(Reflect.apply(fs.statSync, fs, args))) as typeof fs.statSync,
  };
});

const heldFoldersOf = (pass: ProjectionPass) => pass.heldFolders ?? [];

const busy = vi.hoisted(() => new Set<string>());

const removedFolders = vi.hoisted(() => [] as string[]);

const beforeRemoval = vi.hoisted(() => new Map<string, () => void>());

const madeOrWritten = vi.hoisted(() => [] as string[]);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const refuse = (path: string, syscall: string): void => {
    if (!busy.has(path)) return;
    throw Object.assign(new Error(`EBUSY: resource busy or locked, ${syscall} '${path}'`), {
      code: 'EBUSY',
      syscall,
      path,
    });
  };
  return {
    ...server,
    tracedMkdir: (async (...args: Parameters<typeof server.tracedMkdir>) => {
      madeOrWritten.push(String(args[0]));
      return server.tracedMkdir(...args);
    }) as typeof server.tracedMkdir,
    tracedWriteFile: (async (...args: Parameters<typeof server.tracedWriteFile>) => {
      madeOrWritten.push(String(args[0]));
      return server.tracedWriteFile(...args);
    }) as typeof server.tracedWriteFile,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      refuse(from, 'rename');
      madeOrWritten.push(to);
      return server.tracedRename(from, to, publish);
    },
    tracedRmdirSync: (path: string) => {
      refuse(path, 'rmdir');
      beforeRemoval.get(path)?.();
      server.tracedRmdirSync(path);
      removedFolders.push(path);
    },
  };
});

function writesFor(page: string): string[] {
  return madeOrWritten.filter(
    (path) => path.startsWith(page) || isPublicationArtifactOf(path, page),
  );
}

function holdBusy(path: string): void {
  onTestFinished(() => busy.clear());
  busy.add(path);
}

const warningsFor = (warn: Mock, folderId: string) =>
  warn.mock.calls.filter(([fields]) => (fields as { folderId?: string }).folderId === folderId);

let root: string;
let db: NodeProjectDb;
let projector: LocalProjector;
const project = randomUUID();
const binding = randomUUID();
const generation = randomUUID();
const editors: { appender: UpdateAppender; source: Y.Doc }[] = [];

beforeEach(async () => {
  madeOrWritten.length = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-projector-isolation-')));
  db = openNodeSqliteDb(':memory:');
  await applyLocalProjectMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [project, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, project, generation, root],
    );
  });
  projector = new LocalProjector({ db, bindingId: binding, folder: root });
});

afterEach(() => {
  for (const { appender, source } of editors.splice(0)) {
    appender.destroy();
    source.destroy();
  }
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function makeFolder(
  name: string,
  parent?: string,
  folderId: string = randomUUID(),
): Promise<string> {
  await db.query(
    'INSERT INTO folders(folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
    [folderId, project, parent ?? null, name],
  );
  return folderId;
}

async function makeEditor(
  name: string,
  folderId?: string,
): Promise<{ docId: string; append: (text: string) => Promise<void> }> {
  const docId = parseDocId(randomUUID());
  const epoch = randomUUID();
  const source = new Y.Doc();
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  editors.push({ appender, source });
  await db.query(
    'INSERT INTO docs(doc_id, brain_id, name, current_epoch, parent_folder_id) VALUES (?, ?, ?, ?, ?)',
    [docId, project, `${name}.md`, epoch, folderId ?? null],
  );
  return {
    docId,
    append: async (text: string) => {
      const vector = Y.encodeStateVector(source);
      const body = source.getText('source');
      body.insert(body.length, text);
      await appender.append(
        {
          epoch,
          bytes: Y.encodeStateAsUpdate(source, vector),
          metadata: {
            actor: 'agent-exec',
            session: 'writer',
            onBehalfOf: 'principal',
            workspace: project,
            doc: docId,
            timestamp: Date.now(),
            summary: 'Edit',
          },
        },
        'fail-fast',
      );
    },
  };
}

async function mappingOf(folderId: string): Promise<
  | {
      rel_path: string;
      device: string;
      inode: string;
      generation: string;
      binding_epoch: number;
    }
  | undefined
> {
  return (
    await db.query<{
      rel_path: string;
      device: string;
      inode: string;
      generation: string;
      binding_epoch: number;
    }>(
      `SELECT rel_path, device, inode, generation, binding_epoch
      FROM local_projected_folders WHERE folder_id = ?`,
      [folderId],
    )
  ).rows[0];
}

function replaceWithOriginalInside(relPath: string, planted: string): void {
  renameSync(join(root, relPath), join(root, `${relPath}-moved`));
  mkdirSync(join(root, relPath));
  writeFileSync(join(root, relPath, 'planted.txt'), planted);
}

test('a replaced folder is held for the pass while its siblings publish', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();
  const before = await mappingOf(a);

  replaceWithOriginalInside('a', 'replacement bytes');
  await bDoc.append(' b canonical');
  const c = await makeFolder('c');
  await (await makeEditor('doc', c)).append('c canonical');

  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'a', reason: 'folder-replaced' },
  ]);
  expect(pass.conflicts).toEqual([]);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
  expect(readFileSync(join(root, 'c/doc.md'), 'utf8')).toBe('c canonical');
  expect(readFileSync(join(root, 'a/planted.txt'), 'utf8')).toBe('replacement bytes');
  expect(await mappingOf(a)).toEqual(before);
});

test('a document under a replaced folder descendant is held with the folder', async () => {
  const a = await makeFolder('a');
  const ax = await makeFolder('x', a);
  const b = await makeFolder('b');
  const axDoc = await makeEditor('doc', ax);
  const bDoc = await makeEditor('doc', b);
  await axDoc.append('x base');
  await bDoc.append('b base');
  await projector.drain();
  const beforeA = await mappingOf(a);
  const beforeX = await mappingOf(ax);

  replaceWithOriginalInside('a', 'replacement bytes');
  await axDoc.append(' x canonical');
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(existsSync(join(root, 'a/x/doc.md'))).toBe(false);
  expect(await mappingOf(a)).toEqual(beforeA);
  expect(await mappingOf(ax)).toEqual(beforeX);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a reopened projector reports the same folder hold and still publishes the sibling', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();

  replaceWithOriginalInside('a', 'replacement bytes');
  await bDoc.append(' b canonical');
  const reopened = new LocalProjector({ db, bindingId: binding, folder: root });

  const first = await reopened.drain();
  expect(heldFoldersOf(first).map((entry) => entry.relPath)).toContain('a');
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
  const second = await reopened.drain();
  expect(heldFoldersOf(second).map((entry) => entry.relPath)).toContain('a');
  expect(readFileSync(join(root, 'a/planted.txt'), 'utf8')).toBe('replacement bytes');
});

test('a held folder keeps the removal pass from running', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const d = await makeFolder('d');
  await (await makeEditor('doc', a)).append('a base');
  await (await makeEditor('doc', b)).append('b base');
  expect(await projector.drain()).toMatchObject({ conflicts: [] });

  replaceWithOriginalInside('a', 'replacement bytes');
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [d]);
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(existsSync(join(root, 'd'))).toBe(true);
  expect(await mappingOf(d)).toBeDefined();
});

test('a deleted folder whose directory stays busy is held on every pass with its mapping kept, warns once, and is dropped once the directory can be removed', async () => {
  const warn = vi.fn();
  projector = new LocalProjector({ db, bindingId: binding, folder: root, logger: { warn } });
  const d = await makeFolder('d');
  await (await makeEditor('doc', await makeFolder('b'))).append('b base');
  expect(await projector.drain()).toMatchObject({ conflicts: [] });

  holdBusy(join(root, 'd'));
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [d]);
  for (let pass = 0; pass < 3; pass += 1)
    expect(heldFoldersOf(await projector.drain())).toEqual([
      expect.objectContaining({
        folderId: d,
        relPath: 'd',
        reason: 'publication-failed',
        failure: expect.objectContaining({ code: 'EBUSY' }),
      }),
    ]);
  expect(await mappingOf(d)).toBeDefined();
  expect(warningsFor(warn, d)).toHaveLength(1);

  busy.clear();
  expect(heldFoldersOf(await projector.drain())).toEqual([]);
  expect(await mappingOf(d)).toBeUndefined();
  expect(existsSync(join(root, 'd'))).toBe(false);
});

test('a folder whose rename stays busy warns once, and again only when a later rename fails after it moved', async () => {
  const warn = vi.fn();
  projector = new LocalProjector({ db, bindingId: binding, folder: root, logger: { warn } });
  const a = await makeFolder('a');
  await (await makeEditor('doc', a)).append('a base');
  expect(await projector.drain()).toMatchObject({ conflicts: [] });

  holdBusy(join(root, 'a'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a2', a]);
  for (let pass = 0; pass < 3; pass += 1)
    expect(heldFoldersOf(await projector.drain())).toContainEqual(
      expect.objectContaining({ folderId: a, reason: 'publication-failed' }),
    );
  expect(warningsFor(warn, a)).toHaveLength(1);

  busy.clear();
  await projector.drain();
  expect(existsSync(join(root, 'a2'))).toBe(true);

  holdBusy(join(root, 'a2'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a3', a]);
  expect(heldFoldersOf(await projector.drain())).toContainEqual(
    expect.objectContaining({ folderId: a, reason: 'publication-failed' }),
  );
  expect(warningsFor(warn, a)).toHaveLength(2);
});

test.runIf(probeCaseInsensitiveTmp())(
  'a folder renamed by letter case only on a case-insensitive disk takes the new spelling in one pass, keeps its directory and publishes later edits under it',
  async () => {
    const sub = await makeFolder('sub');
    const child = await makeFolder('child', sub);
    const page = await makeEditor('page', sub);
    await page.append('in the folder');
    await (await makeEditor('deep', child)).append('in a child folder');
    expect(await projector.drain()).toMatchObject({ conflicts: [] });
    const before = await mappingOf(sub);
    if (before === undefined) throw new Error('Missing projected folder');

    await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['Sub', sub]);
    const renamed = await projector.drain();

    expect(heldFoldersOf(renamed)).toEqual([]);
    expect(renamed.failedPublications).toBeUndefined();
    expect(readdirSync(root)).toContain('Sub');
    expect(readdirSync(root)).not.toContain('sub');
    expect(await mappingOf(sub)).toMatchObject({
      rel_path: 'Sub',
      device: before.device,
      inode: before.inode,
    });
    expect(await mappingOf(child)).toMatchObject({ rel_path: 'Sub/child' });
    expect(readFileSync(join(root, 'Sub/child/deep.md'), 'utf8')).toBe('in a child folder');

    await page.append(' and edited');
    expect(await projector.drain()).toMatchObject({ conflicts: [] });
    expect(readdirSync(join(root, 'Sub'))).toContain('page.md');
    expect(readFileSync(join(root, 'Sub/page.md'), 'utf8')).toBe('in the folder and edited');
  },
);

async function folderWhosePagesMovedAheadOfIt(): Promise<{ sub: string; child: string }> {
  const sub = await makeFolder('sub');
  const child = await makeFolder('child', sub);
  await (await makeEditor('page', sub)).append('in the folder');
  await (await makeEditor('deep', child)).append('in a child folder');
  expect(await projector.drain()).toMatchObject({ conflicts: [] });

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', sub]);
  const newFoldersHeld = (relPath: string) => relPath === 'moved' || relPath === 'moved/child';
  expect(await projector.drain({ skip: newFoldersHeld })).toMatchObject({ conflicts: [] });
  expect({
    oldFolder: readdirSync(join(root, 'sub')),
    oldChild: readdirSync(join(root, 'sub', 'child')),
    newFolder: readdirSync(join(root, 'moved')).sort(),
  }).toEqual({ oldFolder: ['child'], oldChild: [], newFolder: ['child', 'page.md'] });
  removedFolders.length = 0;
  onTestFinished(() => {
    removedFolders.length = 0;
  });
  return { sub, child };
}

test('a renamed folder whose pages moved ahead of it removes its emptied old folder and child folder, deepest first, once its hold ends', async () => {
  const { sub, child } = await folderWhosePagesMovedAheadOfIt();

  const released = await projector.drain();

  expect(heldFoldersOf(released)).toEqual([]);
  expect(removedFolders).toEqual([join(root, 'sub', 'child'), join(root, 'sub')]);
  expect(existsSync(join(root, 'sub'))).toBe(false);
  expect(await mappingOf(sub)).toMatchObject({ rel_path: 'moved' });
  expect(await mappingOf(child)).toMatchObject({ rel_path: 'moved/child' });
  expect(readFileSync(join(root, 'moved', 'page.md'), 'utf8')).toBe('in the folder');
  expect(readFileSync(join(root, 'moved', 'child', 'deep.md'), 'utf8')).toBe('in a child folder');
});

test('a renamed folder whose pages moved ahead of it keeps its old folder when a file lands in it just before it is removed, naming the file', async () => {
  const { sub } = await folderWhosePagesMovedAheadOfIt();
  onTestFinished(() => beforeRemoval.clear());
  beforeRemoval.set(join(root, 'sub'), () =>
    writeFileSync(join(root, 'sub', 'late.txt'), 'mine\n'),
  );

  const held = await projector.drain();

  expect(heldFoldersOf(held)).toContainEqual(
    expect.objectContaining({
      folderId: sub,
      relPath: 'moved',
      reason: 'publication-failed',
      failure: {
        message: 'Folder rename conflicts with local files',
        needs: {
          kind: 'old-folder-on-disk',
          relPath: 'sub',
          holding: { names: ['late.txt'], count: 1 },
        },
      },
    }),
  );
  expect(removedFolders).toEqual([join(root, 'sub', 'child')]);
  expect(readdirSync(join(root, 'sub'))).toEqual(['late.txt']);
  expect(readFileSync(join(root, 'sub', 'late.txt'), 'utf8')).toBe('mine\n');

  beforeRemoval.clear();
  rmSync(join(root, 'sub', 'late.txt'));
  expect(heldFoldersOf(await projector.drain())).toEqual([]);
  expect(existsSync(join(root, 'sub'))).toBe(false);
  expect(await mappingOf(sub)).toMatchObject({ rel_path: 'moved' });
});

test.each([
  {
    leftover: 'a file the user left there',
    named: 'notes.txt',
    left: ['notes.txt'],
    removedWhileHeld: [['sub', 'child']],
    plant: () => writeFileSync(join(root, 'sub', 'notes.txt'), 'mine\n'),
    clear: () => rmSync(join(root, 'sub', 'notes.txt')),
  },
  {
    leftover: 'a replaced child folder',
    named: 'child/',
    left: ['child'],
    removedWhileHeld: [],
    plant: () => {
      renameSync(join(root, 'sub', 'child'), join(root, 'child-kept'));
      mkdirSync(join(root, 'sub', 'child'));
    },
    clear: () => rmSync(join(root, 'sub', 'child'), { recursive: true }),
  },
])(
  'a renamed folder whose pages moved ahead of it keeps its old folder while it holds $leftover, naming it, and lands once it is gone',
  async ({ named, left, removedWhileHeld, plant, clear }) => {
    const { sub } = await folderWhosePagesMovedAheadOfIt();
    plant();

    const held = await projector.drain();

    expect(heldFoldersOf(held)).toContainEqual(
      expect.objectContaining({
        folderId: sub,
        relPath: 'moved',
        reason: 'publication-failed',
        failure: expect.objectContaining({
          needs: {
            kind: 'old-folder-on-disk',
            relPath: 'sub',
            holding: { names: [named], count: 1 },
          },
        }),
      }),
    );
    expect(removedFolders).toEqual(removedWhileHeld.map((parts) => join(root, ...parts)));
    expect(readdirSync(join(root, 'sub'))).toEqual(left);
    expect(await mappingOf(sub)).toMatchObject({ rel_path: 'sub' });

    clear();
    const landed = await projector.drain();

    expect(heldFoldersOf(landed)).toEqual([]);
    expect(existsSync(join(root, 'sub'))).toBe(false);
    expect(await mappingOf(sub)).toMatchObject({ rel_path: 'moved' });
  },
);

test('a renamed folder whose pages moved ahead of it stays held when its old folder turns into a link while being removed, and lands once the link is gone', async () => {
  const { sub } = await folderWhosePagesMovedAheadOfIt();
  const keptAside = join(root, 'sub-kept-aside');
  onTestFinished(() => beforeRemoval.clear());
  beforeRemoval.set(join(root, 'sub', 'child'), () => {
    renameSync(join(root, 'sub'), keptAside);
    symlinkSync(keptAside, join(root, 'sub'), 'junction');
  });

  const held = await projector.drain();

  expect(heldFoldersOf(held)).toContainEqual(
    expect.objectContaining({
      folderId: sub,
      relPath: 'moved',
      reason: 'publication-failed',
      failure: {
        message: 'Folder rename conflicts with local files',
        needs: { kind: 'old-folder-on-disk', relPath: 'sub' },
      },
    }),
  );
  expect(removedFolders).toEqual([join(root, 'sub', 'child')]);
  expect(lstatSync(join(root, 'sub')).isSymbolicLink()).toBe(true);
  expect(await mappingOf(sub)).toMatchObject({ rel_path: 'sub' });

  beforeRemoval.clear();
  rmSync(join(root, 'sub'));
  const landed = await projector.drain();

  expect(heldFoldersOf(landed)).toEqual([]);
  expect(existsSync(join(root, 'sub'))).toBe(false);
  expect(await mappingOf(sub)).toMatchObject({ rel_path: 'moved' });
});

test('a canonical delete of a held folder drops its mapping without recreating the directory', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  await (await makeEditor('doc', b)).append('b base');
  await projector.drain();

  replaceWithOriginalInside('a', 'replacement bytes');
  const held = await projector.drain();
  expect(heldFoldersOf(held).map((entry) => entry.relPath)).toContain('a');

  rmSync(join(root, 'a'), { recursive: true, force: true });
  await expect(projector.drain()).rejects.toThrow('removed or replaced externally');
  expect(existsSync(join(root, 'a'))).toBe(false);

  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [a]);
  expect(await projector.drain()).toMatchObject({ conflicts: [] });
  expect(await mappingOf(a)).toBeUndefined();
  expect(existsSync(join(root, 'a'))).toBe(false);
});

test('a folder whose name shares the held prefix is still published', async () => {
  const a = await makeFolder('a');
  const ab = await makeFolder('ab');
  await (await makeEditor('doc', a)).append('a base');
  const abDoc = await makeEditor('doc', ab);
  await abDoc.append('ab base');
  await projector.drain();

  replaceWithOriginalInside('a', 'replacement bytes');
  await abDoc.append(' ab canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(readFileSync(join(root, 'ab/doc.md'), 'utf8')).toBe('ab base ab canonical');
  expect(readFileSync(join(root, 'a/planted.txt'), 'utf8')).toBe('replacement bytes');
});

test('a replaced folder that is now a symlink is held for the pass and nothing is written through the link', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();

  rmSync(join(root, 'a'), { recursive: true, force: true });
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'a'));
  await aDoc.append(' a canonical');
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'a', reason: 'folder-replaced' },
  ]);
  expect(pass.conflicts).toEqual([]);
  expect(readdirSync(join(root, 'elsewhere'))).toEqual([]);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a document moved out of a folder that became a symlink is held until the folder is back, and nothing is written or removed through the link', async () => {
  const a = await makeFolder('a');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  await projector.drain();

  renameSync(join(root, 'a'), join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'a'));
  await db.query('UPDATE docs SET parent_folder_id = NULL, name = ? WHERE doc_id = ?', [
    'moved.md',
    aDoc.docId,
  ]);
  await aDoc.append(' moved canonical');
  const held = await projector.drain();

  expect(heldFoldersOf(held).map(({ relPath }) => relPath)).toEqual(['a']);
  expect(existsSync(join(root, 'moved.md'))).toBe(false);
  expect(readdirSync(join(root, 'elsewhere'))).toEqual(['doc.md']);
  expect(readFileSync(join(root, 'elsewhere/doc.md'), 'utf8')).toBe('a base');

  rmSync(join(root, 'a'));
  renameSync(join(root, 'elsewhere'), join(root, 'a'));
  await projector.drain();

  expect(readFileSync(join(root, 'moved.md'), 'utf8')).toBe('a base moved canonical');
  expect(readdirSync(join(root, 'a'))).toEqual([]);
});

test('a document moved out of a folder that became a file lands at its new name with its waiting edit and leaves the file alone, and once the folder is back the edit is not written there', async () => {
  const fileText = (relPath: string) =>
    existsSync(join(root, relPath)) ? readFileSync(join(root, relPath), 'utf8') : 'absent';
  const a = await makeFolder('a');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  await projector.drain();
  renameSync(join(root, 'a'), join(root, 'elsewhere'));
  writeFileSync(join(root, 'a'), 'not a directory');
  await aDoc.append(' waiting');
  expect(heldFoldersOf(await projector.drain()).map(({ relPath }) => relPath)).toEqual(['a']);

  await db.query('UPDATE docs SET parent_folder_id = NULL, name = ? WHERE doc_id = ?', [
    'moved.md',
    aDoc.docId,
  ]);
  await projector.drain();

  expect({ moved: fileText('moved.md'), a: fileText('a') }).toEqual({
    moved: 'a base waiting',
    a: 'not a directory',
  });

  rmSync(join(root, 'a'));
  renameSync(join(root, 'elsewhere'), join(root, 'a'));
  const released = await projector.drain();

  expect({
    conflicts: released.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    moved: fileText('moved.md'),
    old: fileText('a/doc.md'),
  }).toEqual({ conflicts: [], pending: [], moved: 'a base waiting', old: 'a base' });
});

test('a document moved out from under a file into a folder whose rename stays busy waits for that folder, then lands with its waiting edit and leaves the file alone', async () => {
  const fileText = (relPath: string) =>
    existsSync(join(root, relPath)) ? readFileSync(join(root, relPath), 'utf8') : 'absent';
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  await projector.drain();
  renameSync(join(root, 'a'), join(root, 'elsewhere'));
  writeFileSync(join(root, 'a'), 'not a directory');
  await aDoc.append(' waiting');
  expect(heldFoldersOf(await projector.drain()).map(({ relPath }) => relPath)).toEqual(['a']);

  holdBusy(join(root, 'b'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['b2', b]);
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [b, aDoc.docId]);
  const waiting = await projector.drain();

  expect({
    failedFolder: heldFoldersOf(waiting)
      .filter(({ reason }) => reason === 'publication-failed')
      .map(({ relPath }) => relPath)
      .sort(),
    rootEntries: readdirSync(root).sort(),
    a: fileText('a'),
  }).toEqual({
    failedFolder: ['b', 'b2'],
    rootEntries: ['a', 'b', 'elsewhere'],
    a: 'not a directory',
  });

  busy.clear();
  const landed = await projector.drain();

  expect({
    conflicts: landed.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    moved: fileText('b2/doc.md'),
    a: fileText('a'),
    rootEntries: readdirSync(root).sort(),
  }).toEqual({
    conflicts: [],
    pending: [],
    moved: 'a base waiting',
    a: 'not a directory',
    rootEntries: ['a', 'b2', 'elsewhere'],
  });
});

function diskAt(relPath: string): string | string[] {
  const path = join(root, relPath);
  if (!existsSync(path)) return 'absent';
  return lstatSync(path).isDirectory() ? readdirSync(path).sort() : readFileSync(path, 'utf8');
}

async function folderWithChildFolder(): Promise<{ b: string; sub: string }> {
  const b = await makeFolder('b');
  const sub = await makeFolder('sub', b);
  await (await makeEditor('keep', sub)).append('in sub');
  return { b, sub };
}

function childFolderSetAsideForAFile(): void {
  renameSync(join(root, 'b', 'sub'), join(root, 'elsewhere'));
  writeFileSync(join(root, 'b', 'sub'), 'plain file');
}

async function renameWhileBusy(b: string): Promise<void> {
  holdBusy(join(root, 'b'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['dest', b]);
  await projector.drain();
}

async function childFolderBack(): Promise<ProjectionPass> {
  rmSync(join(root, 'dest', 'sub'));
  renameSync(join(root, 'elsewhere'), join(root, 'dest', 'sub'));
  return projector.drain();
}

test('a document moved under a file inside a folder whose rename stays busy waits unwritten, is not written at the old folder name once the rename lands, and lands with its waiting edit once the folder under it is back', async () => {
  const { b, sub } = await folderWithChildFolder();
  const doc = await makeEditor('x');
  await doc.append('x base');
  await projector.drain();
  childFolderSetAsideForAFile();
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [sub, doc.docId]);
  await doc.append(' edited');

  await renameWhileBusy(b);
  expect({ rootEntries: diskAt('.'), x: diskAt('x.md'), sub: diskAt('b/sub') }).toEqual({
    rootEntries: ['b', 'elsewhere', 'x.md'],
    x: 'x base',
    sub: 'plain file',
  });

  busy.clear();
  await projector.drain();
  expect({ rootEntries: diskAt('.'), x: diskAt('x.md'), sub: diskAt('dest/sub') }).toEqual({
    rootEntries: ['dest', 'elsewhere', 'x.md'],
    x: 'x base',
    sub: 'plain file',
  });

  const landed = await childFolderBack();
  expect({
    conflicts: landed.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    rootEntries: diskAt('.'),
    sub: diskAt('dest/sub'),
    moved: diskAt('dest/sub/x.md'),
  }).toEqual({
    conflicts: [],
    pending: [],
    rootEntries: ['dest'],
    sub: ['keep.md', 'x.md'],
    moved: 'x base edited',
  });
});

test('a document moved under a file inside a folder whose rename stays busy and then deleted has its old file removed while the folder waits, and nothing is written at the old folder name once the rename lands', async () => {
  const { b, sub } = await folderWithChildFolder();
  const doc = await makeEditor('x');
  await doc.append('x base');
  await projector.drain();
  childFolderSetAsideForAFile();
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [sub, doc.docId]);
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc.docId]);

  await renameWhileBusy(b);
  expect({ rootEntries: diskAt('.'), sub: diskAt('b/sub') }).toEqual({
    rootEntries: ['b', 'elsewhere'],
    sub: 'plain file',
  });

  busy.clear();
  await projector.drain();
  expect({ rootEntries: diskAt('.'), sub: diskAt('dest/sub') }).toEqual({
    rootEntries: ['dest', 'elsewhere'],
    sub: 'plain file',
  });

  const landed = await childFolderBack();
  expect({
    conflicts: landed.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    rootEntries: diskAt('.'),
    sub: diskAt('dest/sub'),
  }).toEqual({ conflicts: [], pending: [], rootEntries: ['dest'], sub: ['keep.md'] });
});

test('a document created under a file inside a folder whose rename stays busy waits unwritten, is not written at the old folder name once the rename lands, and lands once the folder under it is back', async () => {
  const { b, sub } = await folderWithChildFolder();
  await projector.drain();
  childFolderSetAsideForAFile();
  await (await makeEditor('x', sub)).append('x new');

  await renameWhileBusy(b);
  expect({ rootEntries: diskAt('.'), sub: diskAt('b/sub') }).toEqual({
    rootEntries: ['b', 'elsewhere'],
    sub: 'plain file',
  });

  busy.clear();
  await projector.drain();
  expect({ rootEntries: diskAt('.'), sub: diskAt('dest/sub') }).toEqual({
    rootEntries: ['dest', 'elsewhere'],
    sub: 'plain file',
  });

  const landed = await childFolderBack();
  expect({
    conflicts: landed.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    rootEntries: diskAt('.'),
    sub: diskAt('dest/sub'),
    created: diskAt('dest/sub/x.md'),
  }).toEqual({
    conflicts: [],
    pending: [],
    rootEntries: ['dest'],
    sub: ['keep.md', 'x.md'],
    created: 'x new',
  });
});

test('a deleted folder whose path is now a symlink drops its mapping and leaves the link alone', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();

  rmSync(join(root, 'a'), { recursive: true, force: true });
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'a'));
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [a]);
  await bDoc.append(' b canonical');

  expect(await projector.drain()).toMatchObject({ conflicts: [] });
  expect(await mappingOf(a)).toBeUndefined();
  expect(lstatSync(join(root, 'a')).isSymbolicLink()).toBe(true);
  expect(existsSync(join(root, 'elsewhere'))).toBe(true);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a deleted folder under a held parent that is now a symlink drops its mapping without removing through the link', async () => {
  const a = await makeFolder('a');
  const ax = await makeFolder('x', a);
  await (await makeEditor('doc', a)).append('a base');
  await projector.drain();

  renameSync(join(root, 'a'), join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'a'));
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [ax]);

  expect(await projector.drain({ skip: (relPath) => relPath === 'a' })).toMatchObject({
    conflicts: [],
  });
  expect(await mappingOf(ax)).toBeUndefined();
  expect(lstatSync(join(root, 'elsewhere/x')).isDirectory()).toBe(true);
});

test('a rename already applied on disk at the same inode is not a hold', async () => {
  const a = await makeFolder('a');
  const ax = await makeFolder('x', a);
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  await (await makeEditor('doc', ax)).append('x base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();
  const before = await mappingOf(a);
  const beforeChild = await mappingOf(ax);
  if (before === undefined || beforeChild === undefined)
    throw new Error('Missing projected folder');

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a2', a]);
  renameSync(join(root, 'a'), join(root, 'a2'));
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass)).toEqual([]);
  expect(await mappingOf(a)).toEqual({
    rel_path: 'a2',
    device: before.device,
    inode: before.inode,
    generation: before.generation,
    binding_epoch: before.binding_epoch,
  });
  expect(await mappingOf(ax)).toEqual({
    rel_path: 'a2/x',
    device: beforeChild.device,
    inode: beforeChild.inode,
    generation: beforeChild.generation,
    binding_epoch: beforeChild.binding_epoch,
  });
  expect(before.generation).toBe(generation);
  expect(before.binding_epoch).toBe(1);
  expect(readFileSync(join(root, 'a2/doc.md'), 'utf8')).toBe('a base');
  expect(readFileSync(join(root, 'a2/x/doc.md'), 'utf8')).toBe('x base');
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a folder mapped before birth times were kept takes the birth time of the folder at its path on the next pass, on Linux only', async () => {
  const a = await makeFolder('a');
  await (await makeEditor('doc', a)).append('a base');
  await projector.drain();
  await db.query('UPDATE local_projected_folders SET birth = NULL WHERE folder_id = ?', [a]);

  await projector.drain();

  const { birthtimeNs } = lstatSync(join(root, 'a'), { bigint: true });
  const birth = (
    await db.query<{ birth: string | null }>(
      'SELECT birth FROM local_projected_folders WHERE folder_id = ?',
      [a],
    )
  ).rows[0]?.birth;
  expect(birth).toBe(process.platform === 'linux' && birthtimeNs > 0n ? String(birthtimeNs) : null);
});

test('a folder first mapped where Node could not read birth times is still the mapped folder once it can', async () => {
  const a = await makeFolder('a');
  const doc = await makeEditor('doc', a);
  await doc.append('a base');
  const folder = join(root, 'a');
  mkdirSync(folder);
  const { birthtimeNs } = lstatSync(folder, { bigint: true });
  directoryStats.set(folder, { ctimeNs: birthtimeNs + 1n });
  statx.refused = true;
  onTestFinished(() => {
    directoryStats.delete(folder);
    statx.refused = false;
  });
  await projector.drain();
  statx.refused = false;
  await doc.append(' a canonical');

  const pass = await projector.drain();

  expect(heldFoldersOf(pass)).toEqual([]);
  expect(readFileSync(join(root, 'a/doc.md'), 'utf8')).toBe('a base a canonical');
  const birth = (
    await db.query<{ birth: string | null }>(
      'SELECT birth FROM local_projected_folders WHERE folder_id = ?',
      [a],
    )
  ).rows[0]?.birth;
  expect(birth).toBe(process.platform === 'linux' && birthtimeNs > 0n ? String(birthtimeNs) : null);
});

test('a folder replaced after the pass reads its holds is held by the folder pass', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();
  let armed = true;
  const late = new LocalProjector({
    db,
    bindingId: binding,
    folder: root,
    holdPublication: (relPath) => {
      if (armed && relPath === 'a') {
        armed = false;
        replaceWithOriginalInside('a', 'replacement bytes');
      }
      return false;
    },
  });
  await bDoc.append(' b canonical');

  const pass = await late.drain();

  expect(armed).toBe(false);
  expect(heldFoldersOf(pass).map(({ relPath }) => relPath)).toEqual(['a']);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
  expect(readFileSync(join(root, 'a/planted.txt'), 'utf8')).toBe('replacement bytes');
});

test('a new document under a renamed folder whose disk source was replaced is held at the new path', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  await (await makeEditor('doc', a)).append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a2', a]);
  replaceWithOriginalInside('a', 'replacement bytes');
  await (await makeEditor('fresh', a)).append('fresh canonical');
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map(({ relPath }) => relPath)).toEqual(['a', 'a2']);
  expect(pass.conflicts).toEqual([]);
  expect(existsSync(join(root, 'a2'))).toBe(false);
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a replaced folder that is now a regular file is held for the pass while its siblings publish', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();

  rmSync(join(root, 'a'), { recursive: true, force: true });
  writeFileSync(join(root, 'a'), 'not a directory');
  await aDoc.append(' a canonical');
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'a', reason: 'folder-replaced' },
  ]);
  expect(pass.conflicts).toEqual([]);
  expect(readFileSync(join(root, 'a'), 'utf8')).toBe('not a directory');
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test('a folder not yet on disk whose path holds a regular file is held with the folders under it, and is created once the file is removed', async () => {
  const a = await makeFolder('a');
  const ax = await makeFolder('x', a);
  await (await makeEditor('doc', ax)).append('x canonical');
  const b = await makeFolder('b');
  await (await makeEditor('doc', b)).append('b canonical');
  writeFileSync(join(root, 'a'), 'not a directory');

  const held = await projector.drain();

  expect(heldFoldersOf(held).map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'a', reason: 'folder-replaced' },
  ]);
  expect(held.conflicts).toEqual([]);
  expect(readFileSync(join(root, 'a'), 'utf8')).toBe('not a directory');
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b canonical');

  rmSync(join(root, 'a'));
  const released = await projector.drain();

  expect(heldFoldersOf(released)).toEqual([]);
  expect(released.conflicts).toEqual([]);
  expect(readFileSync(join(root, 'a/x/doc.md'), 'utf8')).toBe('x canonical');
});

test('a canonical rename whose disk source was replaced holds instead of refusing the pass', async () => {
  const a = await makeFolder('a');
  const b = await makeFolder('b');
  const aDoc = await makeEditor('doc', a);
  await aDoc.append('a base');
  const bDoc = await makeEditor('doc', b);
  await bDoc.append('b base');
  await projector.drain();
  const before = await mappingOf(a);

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a2', a]);
  replaceWithOriginalInside('a', 'replacement bytes');
  const pendingBefore = (await LocalProjectionJournal.pending(db, binding)).map((ticket) => [
    ticket.docId,
    ticket.relPath,
  ]);
  await bDoc.append(' b canonical');
  const pass = await projector.drain();

  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(
    (await LocalProjectionJournal.pending(db, binding)).map((ticket) => [
      ticket.docId,
      ticket.relPath,
    ]),
  ).toEqual(pendingBefore);
  expect(await mappingOf(a)).toEqual(before);
  expect(existsSync(join(root, 'a2'))).toBe(false);
  expect(readFileSync(join(root, 'a/planted.txt'), 'utf8')).toBe('replacement bytes');
  expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
});

test.each([
  {
    kind: 'a regular file',
    plant: () => writeFileSync(join(root, 'a'), 'not a directory'),
  },
  {
    kind: 'a symlink',
    plant: () => symlinkSync(join(root, 'elsewhere'), join(root, 'a')),
  },
])(
  'a canonical rename whose disk source is now $kind holds both paths while its siblings publish',
  async ({ plant }) => {
    const a = await makeFolder('a');
    const b = await makeFolder('b');
    const aDoc = await makeEditor('doc', a);
    await aDoc.append('a base');
    const bDoc = await makeEditor('doc', b);
    await bDoc.append('b base');
    await projector.drain();
    const before = await mappingOf(a);

    await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['a2', a]);
    rmSync(join(root, 'a'), { recursive: true, force: true });
    mkdirSync(join(root, 'elsewhere'));
    plant();
    await aDoc.append(' a canonical');
    await bDoc.append(' b canonical');
    const pass = await projector.drain();

    expect(heldFoldersOf(pass).map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
      { relPath: 'a', reason: 'folder-replaced' },
      { relPath: 'a2', reason: 'folder-replaced' },
    ]);
    expect(pass.conflicts).toEqual([]);
    expect(await mappingOf(a)).toEqual(before);
    expect(existsSync(join(root, 'a2'))).toBe(false);
    expect(lstatSync(join(root, 'a')).isDirectory()).toBe(false);
    expect(readdirSync(join(root, 'elsewhere'))).toEqual([]);
    expect(readFileSync(join(root, 'b/doc.md'), 'utf8')).toBe('b base b canonical');
  },
);

async function folderSyncFixture(
  options: {
    readonly nested?: boolean;
    readonly third?: boolean;
    readonly crowd?: number;
    readonly onNamespaceChange?: (change: LocalNamespaceChange) => void;
    readonly onPass?: (pass: LocalFileSyncPass) => void;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-sync-')));
  const content = join(root, 'content');
  const state = join(root, 'state');
  mkdirSync(join(content, 'a'), { recursive: true });
  mkdirSync(join(content, 'b'), { recursive: true });
  mkdirSync(state);
  writeFileSync(join(content, 'a/doc.md'), 'a base\n');
  writeFileSync(join(content, 'b/doc.md'), 'b base\n');
  if (options.nested === true) {
    mkdirSync(join(content, 'a/x'), { recursive: true });
    writeFileSync(join(content, 'a/x/doc.md'), 'x base\n');
  }
  for (let i = 0; i < (options.crowd ?? 0); i++)
    writeFileSync(join(content, `a/page-${i}.md`), `page ${i}\n`);
  if (options.third === true) {
    mkdirSync(join(content, 'c'), { recursive: true });
    writeFileSync(join(content, 'c/doc.md'), 'c base\n');
  }
  const databasePath = join(root, 'project.sqlite');
  let db = openNodeSqliteDb(databasePath);
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  const resources: {
    sync?: LocalFileSync;
    lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.sync?.close();
    } finally {
      try {
        await resources.lease?.release();
      } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const importer = await LocalBrainImport.open({
    db,
    folder: content,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  await importer.stage();
  await importer.activate(async () => {});
  importer.close();
  let storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  let lease = await storage.lease.acquire();
  resources.lease = lease;
  const folderRows = (
    await db.query<{ folder_id: string; name: string }>(
      'SELECT folder_id, name FROM folders WHERE brain_id = ?',
      [brainId],
    )
  ).rows;
  const folderId = (name: string): string => {
    const row = folderRows.find((candidate) => candidate.name === name);
    if (row === undefined) throw new Error(`Missing fixture folder ${name}`);
    return row.folder_id;
  };
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      folder: string;
      update_bytes: Uint8Array;
    }>(
      `SELECT d.doc_id, d.current_epoch, f.name AS folder, r.update_bytes
      FROM docs d
      JOIN replica r ON r.doc_id = d.doc_id
      JOIN folders f ON f.folder_id = d.parent_folder_id
      WHERE r.workspace_id = ?`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const docState = new Map<string, { docId: string; epoch: string; bytes: Uint8Array }>();
  for (const row of rows)
    docState.set(row.folder, {
      docId: row.doc_id,
      epoch: row.current_epoch,
      bytes: row.update_bytes,
    });
  const required = ['a', 'b'];
  if (options.nested === true) required.push('x');
  if (options.third === true) required.push('c');
  for (const name of required)
    if (!docState.has(name)) throw new Error(`Missing imported document ${name}`);
  const docId = (name: string): string => {
    const entry = docState.get(name);
    if (entry === undefined) throw new Error(`Missing fixture document ${name}`);
    return entry.docId;
  };
  const key = (name: string) => ({
    workspaceId: `${bindingId}:${generation}:1`,
    docId: docId(name),
  });
  const edit = async (name: string, text: string): Promise<void> => {
    const entry = docState.get(name);
    if (entry === undefined) throw new Error(`Missing fixture document ${name}`);
    entry.bytes = stageFileContent(entry.bytes, text);
    await storage.transactCanonical((tx) =>
      appendLogUpdate(tx, {
        docId: parseDocId(entry.docId),
        epoch: entry.epoch,
        bytes: entry.bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
  };
  const projectorOptions = (
    extra: { assets?: Pick<LocalAssetLane, 'reconcile'> } = {},
  ): ConstructorParameters<typeof LocalProjector>[0] => ({
    db,
    bindingId,
    folder: content,
    transactCanonical: storage.transactCanonical,
    ...extra,
  });
  let active = new LocalProjector(projectorOptions());
  async function buildSync(): Promise<LocalFileSync> {
    return new LocalFileSync({
      db,
      storage,
      root: await identifyRoot(content),
      bindingId,
      filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
      projector: {
        recoverOwnedPublications: (options) => active.recoverOwnedPublications(options),
        close: () => active.close(),
        heldMove: (revision) => active.heldMove(revision),
        admitPublicationDestination: (file, ownerDocId) =>
          active.admitPublicationDestination(file, ownerDocId),
        drain: (options) => active.drain(options),
      },
      publishResident: async () => undefined,
      ...(options.onNamespaceChange === undefined
        ? {}
        : { onNamespaceChange: options.onNamespaceChange }),
      ...(options.onPass === undefined ? {} : { onPass: options.onPass }),
    });
  }
  let sync = await buildSync();
  resources.sync = sync;
  const reopen = async (): Promise<void> => {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
    db = openNodeSqliteDb(databasePath);
    storage = await createProjectStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: randomUUID(),
    });
    lease = await storage.lease.acquire();
    resources.lease = lease;
    active = new LocalProjector(projectorOptions());
    sync = await buildSync();
    resources.sync = sync;
  };
  return {
    root,
    folder: content,
    bindingId,
    generation,
    edit,
    docId,
    folderId,
    reopen,
    projectorOptions,
    current: () => ({ db, storage, sync, projector: active }),
    get db() {
      return db;
    },
    get storage() {
      return storage;
    },
    get sync() {
      return sync;
    },
    get projector() {
      return active;
    },
    folderMapping: async (name: string) =>
      (
        await db.query<{
          folder_id: string;
          rel_path: string;
          generation: string;
          binding_epoch: number;
          device: string;
          inode: string;
        }>(
          `SELECT folder_id, rel_path, generation, binding_epoch, device, inode
          FROM local_projected_folders WHERE folder_id = ?`,
          [folderId(name)],
        )
      ).rows[0],
    folderRow: async (name: string) =>
      (
        await db.query<{ folder_id: string; name: string; deleted_at: number | null }>(
          'SELECT folder_id, name, deleted_at FROM folders WHERE folder_id = ?',
          [folderId(name)],
        )
      ).rows[0],
    disk: (relPath: string) => readFileSync(join(content, relPath), 'utf8'),
    plant: (relPath: string, text: string) => writeFileSync(join(content, relPath), text),
    replaceWithOriginalOutside: (relPath: string, planted: string) => {
      renameSync(join(content, relPath), join(root, `${relPath}-replaced-backup`));
      mkdirSync(join(content, relPath));
      writeFileSync(join(content, relPath, 'planted.txt'), planted);
    },
    recreateDirectory: (relPath: string, planted: string) => {
      const removed = join(root, `${relPath}-removed`);
      renameSync(join(content, relPath), removed);
      mkdirSync(join(content, relPath));
      writeFileSync(join(content, relPath, 'planted.txt'), planted);
      rmSync(removed, { recursive: true, force: true });
    },
    swapWithOriginalInside: (relPath: string, planted: string) => {
      const original = join(content, `${relPath}-original`);
      renameSync(join(content, relPath), original);
      mkdirSync(join(content, relPath));
      for (const entry of readdirSync(original))
        renameSync(join(original, entry), join(content, relPath, entry));
      writeFileSync(join(content, relPath, 'planted.txt'), planted);
    },
    renameFolder: async (name: string, next: string) => {
      await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', [next, folderId(name)]);
    },
    renameFolderExec: async (from: string, to: string) => {
      await storage.docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`Folder rename admission refused: ${plan.reason}`);
          await storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          origin: 'exec',
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          renamedFolders: [{ from, to }],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        },
      );
    },
    moveDocExec: async (from: DocumentPath, to: DocumentPath) => {
      await storage.docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`Doc move admission refused: ${plan.reason}`);
          await storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          origin: 'exec',
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [{ from, to }],
          renamedFolders: [],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        },
      );
    },
    deleteFolderExec: async (target: string) => {
      await storage.docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`Folder delete admission refused: ${plan.reason}`);
          await storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          origin: 'exec',
          deletedDocs: [],
          deletedFolders: [target],
          renamedDocs: [],
          renamedFolders: [],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        },
      );
    },
    moveDoc: async (name: string, into: string, nextName: string) => {
      await db.query(
        'UPDATE docs SET parent_folder_id = ?, name = ?, name_fold = ? WHERE doc_id = ?',
        [folderId(into), `${nextName}.md`, `${nextName.toLowerCase()}.md`, docId(name)],
      );
    },
    publication: (name: string) =>
      storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readPublication(key(name)),
      ),
    mapping: (name: string) =>
      storage.transactCanonical((tx) => CustodyStore.fromTransaction(tx).readMapping(key(name))),
    recoverOwned: () => active.recoverOwnedPublications(),
    drainProjector: () => active.drain(),
    assetLane: () =>
      new LocalAssetLane({
        bindingId,
        root: content,
        storage,
        filter: {
          isExcluded: () => false,
          isPathIgnored: () => false,
          isDirExcluded: (path) => path === '.openknowledge',
          isSkillFolderFile: () => false,
          isSkillFolderFileAsync: async () => false,
        },
      }),
    copyAsset: (from: string, to: string) =>
      storage.docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`Asset copy admission refused: ${plan.reason}`);
          await storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          origin: 'exec',
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [{ from, to }],
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        },
      ),
    liveAsset: (path: string) =>
      storage.docRegistry
        .folderGraph()
        .flatMap((folder) => folder.assets ?? [])
        .find((asset) => asset.path === path),
    assetCustody: async (assetId: string) =>
      (
        await db.query<{ asset_id: string; rel_path: string; sha256: string }>(
          'SELECT asset_id, rel_path, sha256 FROM asset_custody WHERE workspace_id = ? AND asset_id = ?',
          [`${bindingId}:${generation}:1`, assetId],
        )
      ).rows[0],
    obligations: async (name: string) =>
      (
        await db.query<{
          operation_id: number;
          rel_path: string;
          superseded_by: number | null;
          settled_at: number | null;
        }>(
          `SELECT operation_id, rel_path, superseded_by, settled_at
          FROM local_projection_obligations
          WHERE binding_id = ? AND doc_id = ? ORDER BY operation_id`,
          [bindingId, docId(name)],
        )
      ).rows,
  };
}

test('a folder-only hold refuses settlement with no document conflicts', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  f.swapWithOriginalInside('a', 'replacement bytes');
  await f.edit('a', 'a canonical\n');
  await f.edit('b', 'b canonical\n');

  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(pass.projection.conflicts).toEqual([]);
  expect(heldFoldersOf(pass.projection).map((entry) => entry.relPath)).toContain('a');

  let ran = false;
  const settled = await f.sync
    .withFilesSettled(async () => {
      ran = true;
      return 'ran';
    })
    .then(
      (value) => ({ kind: 'ran' as const, value }),
      (error: unknown) => ({ kind: 'refused' as const, message: String(error) }),
    );
  expect(settled.kind).toBe('refused');
  expect(ran).toBe(false);
  const message = settled.kind === 'refused' ? settled.message : '';
  expect(message).toMatch(/replaced folders: a/);
  expect(message).not.toMatch(/conflicting docs:/);
});

test('flushing a document under a folder-only hold is refused with the folder named', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  f.swapWithOriginalInside('a', 'replacement bytes');
  await f.edit('a', 'a canonical\n');

  const flushed = await f.sync.flushDocuments([f.docId('a')]).then(
    () => ({ kind: 'flushed' as const }),
    (error: unknown) => ({ kind: 'refused' as const, message: String(error) }),
  );
  expect(flushed.kind).toBe('refused');
  const message = flushed.kind === 'refused' ? flushed.message : '';
  expect(message).toMatch(/a\/doc\.md/);
  expect(message).toMatch(/replaced folders: a/);
});

test('flushing the uncovered sibling under a folder-only hold publishes it', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  f.swapWithOriginalInside('a', 'replacement bytes');
  const pass = await f.sync.reconcile();
  expect(heldFoldersOf(pass.projection).map((entry) => entry.relPath)).toContain('a');
  await f.edit('b', 'b canonical\n');

  await f.sync.flushDocuments([f.docId('b')]);
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('intake reports a removed replacement as a folder deletion and drops the mapping', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const before = await f.folderRow('a');
  expect(before).toBeDefined();
  expect(before?.deleted_at).toBeNull();
  expect((await f.folderMapping('a'))?.rel_path).toBe('a');
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  await f.sync.reconcile();
  rmSync(join(f.folder, 'a'), { recursive: true, force: true });
  for (let pass = 0; pass < 4 && (await f.folderMapping('a')) !== undefined; pass += 1)
    await f.sync.reconcile();
  const deleted = await f.folderRow('a');
  expect(deleted).toBeDefined();
  expect(deleted?.folder_id).toBe(before?.folder_id);
  expect(deleted?.name).toBe(before?.name);
  expect(deleted?.deleted_at).toEqual(expect.any(Number));
  expect(await f.folderMapping('a')).toBeUndefined();
  expect(existsSync(join(f.folder, 'a'))).toBe(false);
});

test('a folder deleted and recreated before cleanup is adopted and projects again', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const before = await f.folderMapping('a');
  f.recreateDirectory('a', 'replacement bytes');
  writeFileSync(join(f.folder, 'a/doc.md'), 'a base\n');

  const pass = await f.sync.reconcile();
  expect(heldFoldersOf(pass.projection)).toEqual([]);
  expect((await f.folderMapping('a'))?.folder_id).toBe(before?.folder_id);
  await f.edit('a', 'a canonical\n');
  await f.edit('b', 'b canonical\n');
  const next = await f.sync.reconcile();
  expect(heldFoldersOf(next.projection)).toEqual([]);
  expect(f.disk('a/doc.md')).toBe('a canonical\n');
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('a folder deleted and then recreated at its path, where Linux can hand it the inode it freed, is adopted and projects again', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const before = await f.folderMapping('a');
  rmSync(join(f.folder, 'a'), { recursive: true });
  mkdirSync(join(f.folder, 'a'));
  writeFileSync(join(f.folder, 'a/planted.txt'), 'replacement bytes');
  writeFileSync(join(f.folder, 'a/doc.md'), 'a base\n');

  const pass = await f.sync.reconcile();
  expect(heldFoldersOf(pass.projection)).toEqual([]);
  expect((await f.folderMapping('a'))?.folder_id).toBe(before?.folder_id);
  await f.edit('a', 'a canonical\n');
  const next = await f.sync.reconcile();
  expect(heldFoldersOf(next.projection)).toEqual([]);
  expect(f.disk('a/doc.md')).toBe('a canonical\n');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('an edit not yet on disk survives its folder being deleted and recreated', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.edit('a', 'a canonical\n');
  f.recreateDirectory('a', 'replacement bytes');
  writeFileSync(join(f.folder, 'a/doc.md'), 'a base\n');

  const pass = await f.sync.reconcile();
  expect(heldFoldersOf(pass.projection)).toEqual([]);
  expect(f.disk('a/doc.md')).toBe('a canonical\n');
});

test('a recreated folder whose original was moved elsewhere in the brain stays held', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  renameSync(join(f.folder, 'a'), join(f.folder, 'a-old'));
  mkdirSync(join(f.folder, 'a'));
  writeFileSync(join(f.folder, 'a/planted.txt'), 'replacement bytes');

  const pass = await f.sync.reconcile();
  expect(heldFoldersOf(pass.projection).map((entry) => entry.relPath)).toContain('a');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('a queued recovery under a replaced folder leaves its publication untouched', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.edit('a', 'a queued\n');
  const interruption = new Error('Interrupted after the draft write');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, bytes, options) => {
        await daemonFsAdapter.writeFile(path, bytes, options);
        throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  const owned = await f.publication('a');
  if (owned === null) throw new Error('Expected the interrupted publication');
  expect(owned.phase).toBe('prepared');

  f.replaceWithOriginalOutside('a', 'replacement bytes');
  f.plant('a/doc.md', 'planted document bytes');
  await f.edit('b', 'b canonical\n');

  const recovery = await f.recoverOwned().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.publication('a')).toEqual(owned);
  expect(recovery.kind).toBe('pass');
  expect(
    recovery.kind === 'pass' ? heldFoldersOf(recovery.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');

  const drain = await f.drainProjector().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.publication('a')).toEqual(owned);
  expect(f.disk('a/doc.md')).toBe('planted document bytes');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
  expect(drain.kind).toBe('pass');

  await f.reopen();
  const resumed = await f
    .current()
    .projector.recoverOwnedPublications()
    .then(
      (pass) => ({ kind: 'pass' as const, pass }),
      (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
    );
  expect(await f.publication('a')).toEqual(owned);
  expect(f.disk('a/doc.md')).toBe('planted document bytes');
  expect(resumed.kind).toBe('pass');
  expect(
    resumed.kind === 'pass' ? heldFoldersOf(resumed.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');
});

test('a folder rename over a replaced directory supersedes nothing and publishes the sibling', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.edit('a', 'a canonical\n');
  await f.edit('b', 'b canonical\n');
  await f.renameFolder('a', 'a2');
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  const obligationsBefore = await f.obligations('a');
  const mappingBefore = await f.mapping('a');

  const outcome = await f.projector.drain().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.obligations('a')).toEqual(obligationsBefore);
  expect(await f.mapping('a')).toEqual(mappingBefore);
  expect(existsSync(join(f.folder, 'a2'))).toBe(false);
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(outcome.kind).toBe('pass');
  expect(
    outcome.kind === 'pass' ? heldFoldersOf(outcome.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');

  await f.reopen();
  const mapping = await f.folderMapping('a');
  expect(mapping?.rel_path).toBe('a');
  expect(mapping?.generation).toBe(f.generation);
  expect(mapping?.binding_epoch).toBe(1);
  const resumed = await f.drainProjector().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.obligations('a')).toEqual(obligationsBefore);
  expect(await f.mapping('a')).toEqual(mappingBefore);
  expect(existsSync(join(f.folder, 'a2'))).toBe(false);
  expect(resumed.kind).toBe('pass');
  expect(
    resumed.kind === 'pass' ? heldFoldersOf(resumed.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');
});

test('a rename source removal under a replaced source folder is left pending', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.moveDoc('a', 'b', 'moved');
  await f.edit('a', 'a canonical\n');
  const interruption = new Error('Interrupted after the destination publish');
  const destination = join(f.folder, 'b/moved.md');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === destination) throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  const owned = await f.publication('a');
  if (owned === null) throw new Error('Expected the interrupted publication');
  expect(owned.sourceRemoval).toMatchObject({ relPath: 'a/doc.md', completed: false });

  f.replaceWithOriginalOutside('a', 'replacement bytes');
  f.plant('a/doc.md', 'planted document bytes');

  const outcome = await f.projector.drain().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.publication('a')).toEqual(owned);
  expect(f.disk('a/doc.md')).toBe('planted document bytes');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(outcome.kind).toBe('pass');
  expect(
    outcome.kind === 'pass' ? heldFoldersOf(outcome.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');
});

test('a rename destination under a replaced folder is never written', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.moveDoc('b', 'a', 'moved');
  await f.edit('b', 'b canonical\n');
  const interruption = new Error('Interrupted after the destination publish');
  const destination = join(f.folder, 'a/moved.md');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === destination) throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  const owned = await f.publication('b');
  if (owned === null) throw new Error('Expected the interrupted publication');
  expect(owned.sourceRemoval).toMatchObject({ relPath: 'b/doc.md', completed: false });

  f.replaceWithOriginalOutside('a', 'replacement bytes');

  const outcome = await f.projector.drain().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );
  expect(await f.publication('b')).toEqual(owned);
  expect(existsSync(join(f.folder, 'a/moved.md'))).toBe(false);
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(outcome.kind).toBe('pass');
  expect(
    outcome.kind === 'pass' ? heldFoldersOf(outcome.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');
});

const PIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function admitCatalogCopy(f: Awaited<ReturnType<typeof folderSyncFixture>>) {
  const lane = f.assetLane();
  const projector = new LocalProjector(f.projectorOptions({ assets: lane }));
  writeFileSync(join(f.folder, 'b/pic.png'), PIC_PNG);
  await projector.drain();
  const source = f.storage.docRegistry.resolveAssetPath('b/pic.png');
  if (source === undefined) throw new Error('Expected the admitted source asset');
  await f.copyAsset('b/pic.png', 'a/pic.png');
  const target = f.storage.docRegistry.resolveAssetPath('a/pic.png');
  if (target === undefined) throw new Error('Expected the admitted copy asset');
  return { lane, projector, source, target };
}

type AdmittedAsset = {
  readonly assetId: string;
  readonly sha256: string;
  readonly digestKind: string;
  readonly storedKey: string;
  readonly byteLength: number;
  readonly ext: string;
  readonly contentType: string;
};

async function expectAdmittedCopyState(
  f: Awaited<ReturnType<typeof folderSyncFixture>>,
  source: AdmittedAsset,
  target: AdmittedAsset,
): Promise<void> {
  expect(target.assetId).not.toBe(source.assetId);
  for (const field of [
    'sha256',
    'digestKind',
    'storedKey',
    'byteLength',
    'ext',
    'contentType',
  ] as const)
    expect(target[field]).toEqual(source[field]);
  expect(f.liveAsset('a/pic.png')?.assetId).toBe(target.assetId);
  expect(f.liveAsset('a/pic.png')?.state).toBeUndefined();
  expect(existsSync(join(f.folder, 'a/pic.png'))).toBe(false);
  expect(await f.assetCustody(target.assetId)).toBeUndefined();
  expect(await f.assetCustody(source.assetId)).toMatchObject({ rel_path: 'b/pic.png' });
  expect(readFileSync(join(f.folder, 'b/pic.png')).equals(PIC_PNG)).toBe(true);
}

test('a catalog copy materializes the target bytes and custody without a folder hold', async () => {
  const f = await folderSyncFixture();
  const { lane, projector, source, target } = await admitCatalogCopy(f);
  await expectAdmittedCopyState(f, source, target);

  await projector.drain();

  expect(readFileSync(join(f.folder, 'a/pic.png')).equals(PIC_PNG)).toBe(true);
  expect(await f.assetCustody(target.assetId)).toMatchObject({
    rel_path: 'a/pic.png',
    sha256: source.sha256,
  });
  expect(await lane.pathsForSha256(source.sha256)).toContain('b/pic.png');
});

test('a folder renamed while a projection reconciles assets moves with its asset files on the next projection', async () => {
  const f = await folderSyncFixture();
  const lane = f.assetLane();
  writeFileSync(join(f.folder, 'b/pic.png'), PIC_PNG);
  await new LocalProjector(f.projectorOptions({ assets: lane })).drain();
  const assetId = f.liveAsset('b/pic.png')?.assetId;
  if (assetId === undefined) throw new Error('Expected the admitted asset');
  let renamed = false;
  const renamingMidPass = new LocalProjector(
    f.projectorOptions({
      assets: {
        reconcile: async (...args) => {
          if (!renamed) {
            renamed = true;
            await f.renameFolderExec('b', 'b2');
          }
          await lane.reconcile(...args);
        },
      },
    }),
  );

  await renamingMidPass.drain();
  await new LocalProjector(f.projectorOptions({ assets: lane })).drain();

  expect(readFileSync(join(f.folder, 'b2/pic.png')).equals(PIC_PNG)).toBe(true);
  expect(readFileSync(join(f.folder, 'b2/doc.md'), 'utf8')).toBe('b base\n');
  expect(existsSync(join(f.folder, 'b'))).toBe(false);
  expect(await f.assetCustody(assetId)).toMatchObject({ rel_path: 'b2/pic.png' });
});

test('a catalog copy target under a replaced folder is not materialized', async () => {
  const f = await folderSyncFixture();
  const { lane, projector, source, target } = await admitCatalogCopy(f);
  await expectAdmittedCopyState(f, source, target);

  await f.edit('a', 'a queued\n');
  const interruption = new Error('Interrupted after the draft write');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, bytes, options) => {
        await daemonFsAdapter.writeFile(path, bytes, options);
        throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  f.plant('a/doc.md', 'planted document bytes');

  const owned = await f.publication('a');
  expect(owned?.phase).toBe('prepared');
  const mapped = await f.folderMapping('a');
  const replacement = lstatSync(join(f.folder, 'a'), { bigint: true });
  expect(mapped).toBeDefined();
  expect(`${replacement.dev}:${replacement.ino}`).not.toBe(`${mapped?.device}:${mapped?.inode}`);

  const outcome = await projector.drain().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );

  expect(await f.publication('a')).toEqual(owned);
  expect(f.disk('a/doc.md')).toBe('planted document bytes');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(existsSync(join(f.folder, 'a/pic.png'))).toBe(false);
  expect(await f.assetCustody(target.assetId)).toBeUndefined();
  expect(await f.assetCustody(source.assetId)).toMatchObject({ rel_path: 'b/pic.png' });
  expect(readFileSync(join(f.folder, 'b/pic.png')).equals(PIC_PNG)).toBe(true);
  expect(await lane.pathsForSha256(source.sha256)).toContain('b/pic.png');
  expect(outcome.kind, outcome.kind === 'threw' ? outcome.message : '').toBe('pass');
  expect(
    outcome.kind === 'pass' ? heldFoldersOf(outcome.pass).map((entry) => entry.relPath) : [],
  ).toContain('a');
});

test('a planted descendant under a replaced folder does not refuse the pass', async () => {
  const f = await folderSyncFixture({ nested: true });
  await f.sync.reconcile();
  const beforeA = await f.folderMapping('a');
  const beforeX = await f.folderMapping('x');
  await f.edit('b', 'b canonical\n');
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  symlinkSync(join(f.folder, 'b'), join(f.folder, 'a/x'));

  const outcome = await f.drainProjector().then(
    (pass) => ({ kind: 'pass' as const, pass }),
    (error: unknown) => ({ kind: 'threw' as const, message: String(error) }),
  );

  if (outcome.kind === 'threw')
    throw new Error(`Drain threw instead of holding: ${outcome.message}`);
  expect(heldFoldersOf(outcome.pass).map((entry) => entry.relPath)).toEqual(['a']);
  expect(outcome.pass.conflicts).toEqual([]);
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
  expect(lstatSync(join(f.folder, 'a/x')).isSymbolicLink()).toBe(true);
  expect(await f.folderMapping('a')).toEqual(beforeA);
  expect(await f.folderMapping('x')).toEqual(beforeX);
});

test('an explicitly skipped mapped folder is left local and not held', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const before = await f.folderMapping('a');
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  const skip = (relPath: string) => relPath === 'a' || relPath.startsWith('a/');

  const pass = await f.projector.drain({ skip });
  expect(heldFoldersOf(pass)).toEqual([]);
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
  expect(await f.folderMapping('a')).toEqual(before);

  const recovered = await f.projector.recoverOwnedPublications({ skip });
  expect(heldFoldersOf(recovered)).toEqual([]);
  expect(await f.folderMapping('a')).toEqual(before);
});

test('a real parent rename under a held folder leaves the intermediate obligation alone', async () => {
  const f = await folderSyncFixture({ nested: true });
  await f.sync.reconcile();
  await f.renameFolderExec('a', 'a2');

  const obligations = await f.obligations('x');
  const intermediate = obligations.find((entry) =>
    /^a\.[0-9a-f-]+\/x\/doc\.md$/.test(entry.rel_path),
  );
  const final = obligations.find((entry) => entry.rel_path === 'a2/x/doc.md');
  expect(intermediate).toBeDefined();
  expect(final).toBeDefined();
  expect(intermediate?.settled_at).toBeNull();
  expect(intermediate?.superseded_by).toBeNull();
  const mapping = await f.mapping('x');
  expect(mapping?.relPath).toBe('a/x/doc.md');
  expect(mapping?.relPath).not.toBe(final?.rel_path);
  expect(await f.publication('x')).toBeNull();

  await f.edit('b', 'b canonical\n');
  f.replaceWithOriginalOutside('a', 'replacement bytes');
  const pass = await f.drainProjector();

  const after = await f.obligations('x');
  const intermediateAfter = after.find((entry) => entry.rel_path === intermediate?.rel_path);
  expect(intermediateAfter?.superseded_by).toBeNull();
  expect(intermediateAfter?.settled_at).toBeNull();
  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(await f.mapping('x')).toEqual(mapping);
  expect(f.disk('b/doc.md')).toBe('b canonical\n');
});

test('a fenced recovery still reports the folder hold it already knows', async () => {
  const f = await folderSyncFixture({ third: true });
  await f.sync.reconcile();
  await f.moveDoc('c', 'b', 'moved');
  await f.edit('c', 'c canonical\n');
  const interruption = new Error('Interrupted after the destination publish');
  const destination = join(f.folder, 'b/moved.md');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === destination) throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  expect(await f.publication('c')).not.toBeNull();

  const clean = new LocalProjector({
    ...f.projectorOptions(),
    gitFence: { unchanged: () => false },
  });
  const unheld = await clean.recoverOwnedPublications();
  expect(unheld.fenced).toBe(true);
  expect(heldFoldersOf(unheld)).toEqual([]);

  f.replaceWithOriginalOutside('a', 'replacement bytes');
  const fenced = new LocalProjector({
    ...f.projectorOptions(),
    gitFence: { unchanged: () => false },
  });
  const pass = await fenced.recoverOwnedPublications();
  expect(pass.fenced).toBe(true);
  expect(heldFoldersOf(pass).map((entry) => entry.relPath)).toContain('a');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('a canonical folder delete leaves its mapping while a skipped document beneath it is held', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const mapping = await f.folderMapping('a');
  expect(mapping).toBeDefined();

  await f.moveDocExec(storedDocumentPath('a/doc.md'), storedDocumentPath('b/moved.md'));
  await f.deleteFolderExec('a');
  await f.edit('b', ' b canonical\n');
  rmSync(join(f.folder, 'a'), { recursive: true, force: true });

  const pass = await f.projector.drain({ skip: (relPath: string) => relPath === 'a/doc.md' });

  expect(heldFoldersOf(pass)).toEqual([]);
  expect(await f.folderMapping('a')).toEqual(mapping);
  expect(f.disk('b/doc.md')).toContain('b canonical');
  expect(existsSync(join(f.folder, 'b/moved.md'))).toBe(false);
  const moved = (await f.obligations('a')).find((entry) => entry.rel_path === 'b/moved.md');
  expect(moved).toBeDefined();
  expect(moved?.settled_at).toBeNull();
  const row = await f.folderRow('a');
  expect(row.deleted_at).not.toBeNull();
});

test('a symlinked folder is held for the pass, after recovery has settled its siblings', async () => {
  const f = await folderSyncFixture({ third: true });
  await f.sync.reconcile();
  await f.moveDoc('c', 'b', 'moved');
  await f.edit('c', 'c canonical\n');
  const interruption = new Error('Interrupted after the destination publish');
  const destination = join(f.folder, 'b/moved.md');
  const hostile = new LocalProjector({
    ...f.projectorOptions(),
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === destination) throw interruption;
      },
    },
  });
  await expect(hostile.drain()).rejects.toBe(interruption);
  expect(await f.publication('c')).not.toBeNull();

  rmSync(join(f.folder, 'a'), { recursive: true, force: true });
  mkdirSync(join(f.root, 'elsewhere'));
  symlinkSync(join(f.root, 'elsewhere'), join(f.folder, 'a'));
  const clean = new LocalProjector(f.projectorOptions());

  const pass = await clean.drain();
  expect(heldFoldersOf(pass).map(({ relPath }) => relPath)).toEqual(['a']);
  expect(await f.publication('c')).toBeNull();
  expect(readdirSync(join(f.root, 'elsewhere'))).toEqual([]);
});

test('a targeted refresh of a document under a replaced folder refuses to publish into it', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  f.swapWithOriginalInside('a', 'replacement bytes');
  writeFileSync(join(f.folder, 'a/doc.md'), 'a outside edit\n');
  const name = f.storage.docRegistry.pathForId(parseDocId(f.docId('a')));
  if (name === undefined) throw new Error('Missing fixture document name');

  await expect(f.sync.recheckDocuments([name])).rejects.toThrow(/replaced folder a\b/);
  expect(await f.publication('a')).toBeNull();
  expect(f.disk('a/doc.md')).toBe('a outside edit\n');
  expect(f.disk('a/planted.txt')).toBe('replacement bytes');
});

test('restoring disk acks leaves out documents under a replaced folder', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.edit('a', 'a canonical\n');
  await f.edit('b', 'b canonical\n');
  await f.sync.reconcile();
  const nameOf = (folder: string) => f.storage.docRegistry.pathForId(parseDocId(f.docId(folder)));
  const healthy: string[] = [];
  await f.sync.restoreDiskAcks((name) => healthy.push(name));
  expect(healthy).toEqual(expect.arrayContaining([nameOf('a'), nameOf('b')]));

  f.swapWithOriginalInside('a', 'replacement bytes');
  const emitted: string[] = [];
  await f.sync.restoreDiskAcks((name) => emitted.push(name));

  expect(emitted).toContain(nameOf('b'));
  expect(emitted).not.toContain(nameOf('a'));
});

const inodeOf = (path: string): bigint => lstatSync(path, { bigint: true }).ino;

async function unsettled(f: Awaited<ReturnType<typeof folderSyncFixture>>): Promise<number> {
  return (
    (
      await f.db.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM local_projection_obligations
        WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL`,
        [f.bindingId],
      )
    ).rows[0]?.n ?? 0
  );
}

async function mappedUnder(
  f: Awaited<ReturnType<typeof folderSyncFixture>>,
  prefix: string,
): Promise<string[]> {
  return (
    await f.db.query<{ rel_path: string }>(
      'SELECT rel_path FROM doc_mapping WHERE workspace_id = ? ORDER BY rel_path',
      [`${f.bindingId}:${f.generation}:1`],
    )
  ).rows
    .map((row) => row.rel_path)
    .filter((relPath) => relPath.startsWith(prefix));
}

test.runIf(process.platform === 'linux')(
  'a replacement on the same inode gets the renamed page when only an ancestor shows a creation time',
  async () => {
    const f = await folderSyncFixture();
    const source = join(f.folder, 'a');
    const destination = join(f.folder, 'renamed');
    await changeAfterBirth(f.root);
    const brain = lstatSync(f.folder, { bigint: true });
    const original = lstatSync(source, { bigint: true });
    onTestFinished(() => directoryStats.clear());
    directoryStats.set(f.folder, { ctimeNs: brain.birthtimeNs });
    directoryStats.set(source, { ctimeNs: original.birthtimeNs });
    await f.projector.drain();
    expect(await mappedUnder(f, 'a/')).toEqual(['a/doc.md']);
    const recorded = await f.db.query<{ birth: string | null }>(
      'SELECT birth FROM local_projected_folders WHERE folder_id = ?',
      [f.folderId('a')],
    );
    expect(recorded.rows).toEqual([{ birth: String(original.birthtimeNs) }]);

    await f.renameFolderExec('a', 'renamed');
    rmSync(source, { recursive: true });
    mkdirSync(destination);
    const birth = original.birthtimeNs + 1n;
    directoryStats.set(destination, { ino: original.ino, birthtimeNs: birth, ctimeNs: birth });
    await f.projector.drain();

    expect(readdirSync(destination)).toEqual(['doc.md']);
    expect(f.disk('renamed/doc.md')).toBe('a base\n');
  },
);

test('a catalog folder rename moves the directory once and keeps every page file', async () => {
  const f = await folderSyncFixture({ crowd: 12 });
  await f.sync.reconcile();
  const pages = readdirSync(join(f.folder, 'a')).sort();
  const before = pages.map((page) => inodeOf(join(f.folder, 'a', page)));
  await f.renameFolder('a', 'a2');

  const pass = await f.projector.drain();

  expect(pass.conflicts).toEqual([]);
  expect(existsSync(join(f.folder, 'a'))).toBe(false);
  expect(readdirSync(join(f.folder, 'a2')).sort()).toEqual(pages);
  expect(pages.map((page) => inodeOf(join(f.folder, 'a2', page)))).toEqual(before);
  expect(await unsettled(f)).toBe(0);
  expect(await mappedUnder(f, 'a/')).toEqual([]);
  expect(await mappedUnder(f, 'a2/')).toEqual(pages.map((page) => `a2/${page}`));
});

test('a page edited on disk after its folder moved is held as a conflict, not overwritten', async () => {
  const f = await folderSyncFixture({ crowd: 4 });
  await f.sync.reconcile();
  await f.renameFolder('a', 'a2');
  const folder = await f.folderMapping('a');
  renameSync(join(f.folder, 'a'), join(f.folder, 'a2'));
  await f.storage.transactCanonical((tx) => {
    tx.query('UPDATE local_projected_folders SET rel_path = ? WHERE folder_id = ?', [
      'a2',
      folder?.folder_id,
    ]);
    CustodyStore.fromTransaction(tx).carryFolderMappings(
      `${f.bindingId}:${f.generation}:1`,
      'a',
      'a2',
    );
  });
  f.plant('a2/page-1.md', 'edited by hand\n');
  const untouched = inodeOf(join(f.folder, 'a2/page-2.md'));

  const pass = await f.projector.drain();

  expect(pass.conflicts).toHaveLength(1);
  expect(f.disk('a2/page-1.md')).toBe('edited by hand\n');
  expect(inodeOf(join(f.folder, 'a2/page-2.md'))).toBe(untouched);
  expect(await mappedUnder(f, 'a/')).toEqual([]);
  expect(await mappedUnder(f, 'a2/page-1')).toEqual(['a2/page-1.md']);
});

test('closing the projector stops a pass between publications and a later pass finishes', async () => {
  const f = await folderSyncFixture({ crowd: 12 });
  await f.sync.reconcile();
  await f.renameFolder('a', 'a2');
  const total = await unsettled(f);
  let published = 0;
  const projector: LocalProjector = new LocalProjector({
    ...f.projectorOptions(),
    onPublished: async () => {
      published += 1;
      if (published === 2) projector.close();
    },
  });

  const pass = await projector.drain();

  expect(pass.stopped).toBe(true);
  expect(published).toBe(2);
  expect(await unsettled(f)).toBe(total - 2);
  expect((await projector.drain()).settled).toBe(0);
  expect(await unsettled(f)).toBe(total - 2);

  await new LocalProjector(f.projectorOptions()).drain();
  expect(await unsettled(f)).toBe(0);
  expect(readdirSync(join(f.folder, 'a2')).sort()).toEqual(
    ['doc.md', ...Array.from({ length: 12 }, (_, i) => `page-${i}.md`)].sort(),
  );
});

test('stopping file sync ends a pass before intake and a later sync imports the outside files', async () => {
  const f = await folderSyncFixture({});
  await f.sync.reconcile();
  for (let i = 0; i < 12; i++) f.plant(`outside-${i}.md`, `outside ${i}\n`);

  const pending = f.sync.reconcile();
  f.sync.stopProjection();
  const pass = await pending;

  expect(pass.projection.stopped).toBe(true);
  expect(pass.accepted).toBe(0);
  expect(await mappedUnder(f, 'outside-')).toEqual([]);

  await f.reopen();
  await f.sync.reconcile();
  expect(await mappedUnder(f, 'outside-')).toHaveLength(12);
});

test('stopping file sync during intake ends the pass at the next file and a later sync imports the rest', async () => {
  let armed = false;
  let created = 0;
  const passes: LocalFileSyncPass[] = [];
  const f = await folderSyncFixture({
    onNamespaceChange: (change) => {
      if (!armed || change.kind !== 'created') return;
      created += 1;
      if (created === 3) f.sync.stopProjection();
    },
    onPass: (pass) => {
      if (armed) passes.push(pass);
    },
  });
  await f.sync.reconcile();
  for (let i = 0; i < 12; i++) f.plant(`outside-${i}.md`, `outside ${i}\n`);
  armed = true;

  const pass = await f.sync.reconcile();

  expect(pass.projection.stopped).toBe(true);
  expect(created).toBe(3);
  expect(await mappedUnder(f, 'outside-')).toHaveLength(3);
  expect(passes).toEqual([]);

  armed = false;
  await f.reopen();
  await f.sync.reconcile();
  expect(await mappedUnder(f, 'outside-')).toHaveLength(12);
});

test('quiescing file sync waits for a pass queued after it began waiting', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  const order: string[] = [];

  const first = f.sync.reconcile().then(() => {
    order.push('first');
  });
  const quiet = f.sync.quiesce().then(() => {
    order.push('quiet');
  });
  const second = f.sync.reconcile().then(() => {
    order.push('second');
  });
  await Promise.all([first, quiet, second]);

  expect(order).toEqual(['first', 'second', 'quiet']);
});

test('quiescing file sync schedules no interval pass while it waits', async () => {
  let passes = 0;
  const clock = createManualClock();
  onTestFinished(installWatcherClock(clock));
  const f = await folderSyncFixture({
    onPass: () => {
      passes += 1;
    },
  });
  await f.sync.start(() => undefined, { safetyFloorMs: 100 });
  expect(clock.pendingTimers()).toBeGreaterThan(0);
  const settled = passes;

  const inFlight = f.sync.reconcile();
  const quiet = f.sync.quiesce();
  clock.advance(1000);
  await Promise.all([inFlight, quiet]);

  expect(passes).toBe(settled + 1);
});

test('a pass queued after quiesced file sync goes quiet ends stopped without importing', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.sync.quiesce();
  writeFileSync(join(f.folder, 'late-arrival.md'), '# late\n');

  const pass = await f.sync.reconcile();

  expect(pass.projection.stopped).toBe(true);
  expect(await mappedUnder(f, 'late-')).toEqual([]);
});

test('a targeted refresh after file sync stops is refused instead of reported as published', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  writeFileSync(join(f.folder, 'a/doc.md'), 'a outside edit\n');
  const name = f.storage.docRegistry.pathForId(parseDocId(f.docId('a')));
  if (name === undefined) throw new Error('Missing fixture document name');
  f.sync.stopProjection();

  await expect(f.sync.recheckDocuments([name])).rejects.toThrow(/projection stopped for shutdown/);
  expect(f.disk('a/doc.md')).toBe('a outside edit\n');
});

test('a folder rename and an edit committed before the next drain publish the edit at the moved path', async () => {
  const f = await folderSyncFixture();
  await f.sync.reconcile();
  await f.edit('a', 'a canonical\n');
  await f.drainProjector();
  expect(f.disk('a/doc.md')).toBe('a canonical\n');

  await f.renameFolderExec('a', 'a2');
  await f.edit('a', 'a edited with its folder move\n');
  const pass = await f.drainProjector();

  expect(pass.conflicts).toEqual([]);
  expect(f.disk('a2/doc.md')).toBe('a edited with its folder move\n');
  expect(existsSync(join(f.folder, 'a'))).toBe(false);
  expect((await f.mapping('a'))?.relPath).toBe('a2/doc.md');
});

test('a renamed folder whose pages moved ahead of it moves a page still in its old folder once that page can publish, then removes the emptied old folder', async () => {
  const sub = await makeFolder('sub');
  await (await makeEditor('a', sub)).append('still in the old folder');
  await (await makeEditor('b', sub)).append('moved ahead');
  expect(await projector.drain()).toMatchObject({ conflicts: [] });

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', sub]);
  const pageHeld = (relPath: string) => relPath === 'moved/a.md';
  expect(
    await projector.drain({ skip: (relPath) => relPath === 'moved' || pageHeld(relPath) }),
  ).toMatchObject({ conflicts: [] });
  const waiting = await projector.drain({ skip: pageHeld });
  expect(heldFoldersOf(waiting)).toContainEqual(
    expect.objectContaining({
      folderId: sub,
      relPath: 'moved',
      reason: 'publication-failed',
      failure: expect.objectContaining({
        needs: {
          kind: 'old-folder-on-disk',
          relPath: 'sub',
          holding: { names: ['a.md'], count: 1 },
        },
      }),
    }),
  );
  expect({
    oldFolder: readdirSync(join(root, 'sub')),
    newFolder: readdirSync(join(root, 'moved')),
  }).toEqual({ oldFolder: ['a.md'], newFolder: ['b.md'] });

  await projector.drain();
  const landed = await projector.drain();

  expect(heldFoldersOf(landed)).toEqual([]);
  expect(existsSync(join(root, 'sub'))).toBe(false);
  expect(readdirSync(join(root, 'moved')).sort()).toEqual(['a.md', 'b.md']);
  expect(readFileSync(join(root, 'moved', 'a.md'), 'utf8')).toBe('still in the old folder');
  expect(await mappingOf(sub)).toMatchObject({ rel_path: 'moved' });
});

test('a folder renamed out of a directory another waiting folder also records leaves that folder its own record, so the waiting folder never takes the renamed directory', async () => {
  const renamed = await makeFolder('sub');
  await projector.drain();
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', renamed]);
  const resident = await makeFolder('sub');
  await (await makeEditor('notes', resident)).append('notes');
  let holding = true;
  const waiting = new LocalProjector({
    db,
    bindingId: binding,
    folder: root,
    holdPublication: (relPath) => holding && relPath === 'moved',
  });
  await waiting.drain();
  const notes = inodeOf(join(root, 'sub/notes.md'));

  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['other', resident]);
  await waiting.drain();
  expect({
    renamed: (await mappingOf(renamed))?.rel_path,
    resident: (await mappingOf(resident))?.rel_path,
  }).toEqual({ renamed: 'sub', resident: 'other' });
  holding = false;
  const pass = await waiting.drain();

  const listing = (relPath: string) =>
    existsSync(join(root, relPath)) ? readdirSync(join(root, relPath)).sort() : 'absent';
  expect({
    heldFolders: heldFoldersOf(pass),
    old: listing('sub'),
    resident: listing('other'),
    renamed: listing('moved'),
    notes: inodeOf(join(root, 'other/notes.md')),
  }).toEqual({ heldFolders: [], old: 'absent', resident: ['notes.md'], renamed: [], notes });
});

test('a child folder moved out of a folder renamed in the same batch leaves no empty copy of itself in the renamed folder', async () => {
  const parent = await makeFolder('g');
  const child = await makeFolder('x', parent);
  await (await makeEditor('d', child)).append('d');
  const far = await makeFolder('far-away');
  await projector.drain();

  await db.query('UPDATE folders SET parent_folder_id = ? WHERE folder_id = ?', [far, child]);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['h', parent]);
  const pass = await projector.drain();

  const listing = (relPath: string) =>
    existsSync(join(root, relPath)) ? readdirSync(join(root, relPath)).sort() : 'absent';
  expect({
    heldFolders: heldFoldersOf(pass),
    old: listing('g'),
    renamed: listing('h'),
    moved: listing('far-away/x'),
  }).toEqual({ heldFolders: [], old: 'absent', renamed: [], moved: ['d.md'] });
});

test('a page moved out of a folder renamed in the same batch lands with the folder in one pass and holds nothing', async () => {
  const parent = await makeFolder('g');
  const page = await makeEditor('d', parent);
  await page.append('d');
  const far = await makeFolder('far-away');
  await projector.drain();

  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [far, page.docId]);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['h', parent]);
  await page.append(' moved');
  const pass = await projector.drain();

  const listing = (relPath: string) =>
    existsSync(join(root, relPath)) ? readdirSync(join(root, relPath)).sort() : 'absent';
  expect({
    heldFolders: heldFoldersOf(pass),
    old: listing('g'),
    renamed: listing('h'),
    moved: listing('far-away'),
    page: readFileSync(join(root, 'far-away/d.md'), 'utf8'),
  }).toEqual({ heldFolders: [], old: 'absent', renamed: [], moved: ['d.md'], page: 'd moved' });
});

async function pageMovedIntoChildFolderThenParentRenamed(): Promise<() => string[]> {
  const b = await makeFolder('b');
  const sub = await makeFolder('sub', b);
  await (await makeEditor('keep', sub)).append('in sub');
  const page = await makeEditor('x');
  await page.append('x base');
  await projector.drain();
  madeOrWritten.length = 0;

  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [sub, page.docId]);
  await page.append(' edited');
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['dest', b]);

  expect(
    (await LocalProjectionJournal.pending(db, binding)).map(({ relPath, pathRevision }) => ({
      relPath,
      pathRevision,
    })),
  ).toEqual([
    { relPath: 'b/sub/x.md', pathRevision: 2 },
    { relPath: 'b/sub/x.md', pathRevision: 2 },
    { relPath: 'dest/sub/keep.md', pathRevision: 2 },
    { relPath: 'dest/sub/x.md', pathRevision: 3 },
  ]);
  const oldName = join(root, 'b');
  return () => [
    ...new Set(
      madeOrWritten
        .filter((path) => path.startsWith(`${oldName}/`))
        .map((path) =>
          path.slice(root.length + 1).replace(/\.publication-[a-z]+\.tmp\.[0-9a-f-]+$/, ''),
        ),
    ),
  ];
}

async function expectLandedUnderNewName(landed: ProjectionPass): Promise<void> {
  expect({
    conflicts: landed.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    sub: readdirSync(join(root, 'dest', 'sub')).sort(),
    moved: readFileSync(join(root, 'dest', 'sub', 'x.md'), 'utf8'),
  }).toEqual({ conflicts: [], pending: [], sub: ['keep.md', 'x.md'], moved: 'x base edited' });
}

test("a page moved into a child folder and then that folder's parent renamed, both before the next pass, is written nowhere under the old name while the rename stays busy or once it lands", async () => {
  const writtenAtOldName = await pageMovedIntoChildFolderThenParentRenamed();
  holdBusy(join(root, 'b'));
  const waiting = await projector.drain();
  expect({
    failedFolders: heldFoldersOf(waiting)
      .filter(({ reason }) => reason === 'publication-failed')
      .map(({ relPath }) => relPath)
      .sort(),
    rootEntries: readdirSync(root).sort(),
    oldSub: readdirSync(join(root, 'b', 'sub')).sort(),
    writtenAtOldName: writtenAtOldName(),
  }).toEqual({
    failedFolders: ['b', 'dest'],
    rootEntries: ['b', 'x.md'],
    oldSub: ['keep.md'],
    writtenAtOldName: [],
  });

  busy.clear();
  await expectLandedUnderNewName(await projector.drain());
  expect(writtenAtOldName()).toEqual([]);
  expect(readdirSync(root).sort()).toEqual(['dest']);
});

test("a page moved into a child folder and then that folder's parent renamed, both before the next pass, is written nowhere under the old name when the rename goes through at once", async () => {
  const writtenAtOldName = await pageMovedIntoChildFolderThenParentRenamed();
  await expectLandedUnderNewName(await projector.drain());
  expect(writtenAtOldName()).toEqual([]);
  expect(readdirSync(root).sort()).toEqual(['dest']);
});

test('an older save of a page moved into a renamed folder is retired while the rename is busy, and an outside edit to the page file before the rename lands is kept', async () => {
  const writtenAtOldName = await pageMovedIntoChildFolderThenParentRenamed();
  const newest = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (newest === undefined) throw new Error('missing ticket');
  holdBusy(join(root, 'b'));
  await projector.drain();
  expect((await LocalProjectionJournal.pending(db, binding)).map(({ relPath }) => relPath)).toEqual(
    ['dest/sub/keep.md', 'dest/sub/x.md'],
  );

  writeFileSync(join(root, 'x.md'), 'x edited outside');
  busy.clear();
  const released = await projector.drain();

  const conflicts = await db.transaction((tx) =>
    CustodyStore.fromTransaction(tx)
      .readConflicts({ workspaceId: `${binding}:${generation}:1`, docId: newest.docId })
      .map(({ reason, createdSeq }) => ({
        reason,
        raisedAt: tx.query<{ rel_path: string }>(
          'SELECT rel_path FROM local_projection_obligations WHERE operation_id = ?',
          [createdSeq],
        ).rows[0]?.rel_path,
      })),
  );
  expect({
    conflicts: released.conflicts,
    reasons: conflicts,
    outside: readFileSync(join(root, 'x.md'), 'utf8'),
    rootEntries: readdirSync(root).sort(),
    sub: readdirSync(join(root, 'dest', 'sub')).sort(),
    writtenAtOldName: writtenAtOldName(),
  }).toEqual({
    conflicts: [newest.docId],
    reasons: [{ raisedAt: 'dest/sub/x.md', reason: 'rename-versus-external-edit' }],
    outside: 'x edited outside',
    rootEntries: ['dest', 'x.md'],
    sub: ['keep.md'],
    writtenAtOldName: [],
  });
});

test('a page moved into a folder, deleted, and restored after the folder is renamed, all before the next pass, keeps an outside edit to its file and lands in the renamed folder', async () => {
  const b = await makeFolder('b');
  await (await makeEditor('keep', b)).append('in b');
  const page = await makeEditor('x');
  await page.append('x base');
  await projector.drain();
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [b, page.docId]);
  await page.append(' in b');
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), page.docId]);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['dest', b]);
  await db.query('UPDATE docs SET deleted_at = NULL WHERE doc_id = ?', [page.docId]);
  writeFileSync(join(root, 'x.md'), 'x edited outside');

  const pass = await projector.drain();

  expect({
    conflicts: pass.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    outside: readFileSync(join(root, 'x.md'), 'utf8'),
    rootEntries: readdirSync(root).sort(),
    dest: readdirSync(join(root, 'dest')).sort(),
    restored: readFileSync(join(root, 'dest', 'x.md'), 'utf8'),
  }).toEqual({
    conflicts: [],
    pending: [],
    outside: 'x edited outside',
    rootEntries: ['dest', 'x.md'],
    dest: ['keep.md', 'x.md'],
    restored: 'x base in b',
  });
  await page.append(' after');
  expect((await projector.drain()).conflicts).toEqual([]);
  expect(readFileSync(join(root, 'dest', 'x.md'), 'utf8')).toBe('x base in b after');
});

async function pageMovedThroughAHeldFolderToAnother(): Promise<{
  other: Awaited<ReturnType<typeof makeEditor>>;
  page: Awaited<ReturnType<typeof makeEditor>>;
  held: string;
  writtenInHeldFolder: (name: string) => string[];
}> {
  const held = await makeFolder('b');
  await (await makeEditor('keep', held)).append('in b');
  const c = await makeFolder('c');
  const other = await makeEditor('other', c);
  await other.append('other base');
  const page = await makeEditor('x');
  await page.append('x base');
  await projector.drain();
  madeOrWritten.length = 0;
  return {
    other,
    page,
    held,
    writtenInHeldFolder: (name) => writesFor(join(root, name, 'x.md')),
  };
}

async function movedOutBeforeTheHoldClears(
  fixture: Awaited<ReturnType<typeof pageMovedThroughAHeldFolderToAnother>>,
  heldName: string,
): Promise<void> {
  const { other, page, held } = fixture;
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [held, page.docId]);
  await page.append(' in held');
  const movedIn = await projector.drain();
  expect({
    held: heldFoldersOf(movedIn).map(({ relPath }) => relPath),
    page: readFileSync(join(root, 'x.md'), 'utf8'),
  }).toEqual({ held: expect.arrayContaining([heldName]), page: 'x base' });

  const c = (
    await db.query<{ folder_id: string }>('SELECT folder_id FROM folders WHERE name = ?', ['c'])
  ).rows[0]?.folder_id;
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [c, page.docId]);
  await page.append(' then c');
  await other.append(' edited while held');
  const movedOut = await projector.drain();
  expect({
    held: heldFoldersOf(movedOut).map(({ relPath }) => relPath),
    page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
    other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
  }).toEqual({
    held: expect.arrayContaining([heldName]),
    page: 'x base in held then c',
    other: 'other base edited while held',
  });
}

async function expectSettledInC(
  fixture: Awaited<ReturnType<typeof pageMovedThroughAHeldFolderToAnother>>,
  heldName: string,
  released: ProjectionPass,
): Promise<void> {
  expect({
    conflicts: released.conflicts,
    held: heldFoldersOf(released),
    pending: await LocalProjectionJournal.pending(db, binding),
    heldFolder: readdirSync(join(root, heldName)).sort(),
    c: readdirSync(join(root, 'c')).sort(),
    page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
    other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
    written: fixture.writtenInHeldFolder(heldName),
  }).toEqual({
    conflicts: [],
    held: [],
    pending: [],
    heldFolder: ['keep.md'],
    c: ['other.md', 'x.md'],
    page: 'x base in held then c',
    other: 'other base edited while held and after',
    written: [],
  });
}

test('a page moved into a folder whose rename is busy, and out to another folder before the rename lands, stays there and writes nothing in the renamed folder', async () => {
  const fixture = await pageMovedThroughAHeldFolderToAnother();
  holdBusy(join(root, 'b'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['dest', fixture.held]);
  await movedOutBeforeTheHoldClears(fixture, 'dest');

  busy.clear();
  await fixture.other.append(' and after');
  const released = await projector.drain();

  expect(readdirSync(root).sort()).toEqual(['c', 'dest']);
  await expectSettledInC(fixture, 'dest', released);
  expect((await projector.drain()).conflicts).toEqual([]);
});

test('a page moved into a replaced folder, and out to another folder before the folder is put back, stays there and writes nothing in the put-back folder', async () => {
  const fixture = await pageMovedThroughAHeldFolderToAnother();
  replaceWithOriginalInside('b', 'replacement bytes');
  await movedOutBeforeTheHoldClears(fixture, 'b');

  rmSync(join(root, 'b'), { recursive: true });
  renameSync(join(root, 'b-moved'), join(root, 'b'));
  await fixture.other.append(' and after');
  const released = await projector.drain();

  expect(readdirSync(root).sort()).toEqual(['b', 'c']);
  await expectSettledInC(fixture, 'b', released);
  expect((await projector.drain()).conflicts).toEqual([]);
});

test.each(['busy', 'busy and its file held'] as const)(
  'a page edited at its recorded file in a folder whose rename is %s, then moved out before the rename lands, saves that edit before moving and writes nothing under the new name',
  async (hold) => {
    const b = await makeFolder('b');
    await (await makeEditor('keep', b)).append('in b');
    const c = await makeFolder('c');
    const other = await makeEditor('other', c);
    await other.append('other base');
    const page = await makeEditor('x', b);
    await page.append('x base');
    await projector.drain();
    let fileHeld = hold === 'busy and its file held';
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder: root,
      holdPublication: (relPath) => fileHeld && relPath === 'b/x.md',
    });
    madeOrWritten.length = 0;
    const text = (relPath: string) =>
      existsSync(join(root, relPath)) ? readFileSync(join(root, relPath), 'utf8') : 'absent';

    holdBusy(join(root, 'b'));
    await page.append(' edited');
    const edit = (await LocalProjectionJournal.pending(db, binding)).at(-1);
    if (edit === undefined || edit.relPath !== 'b/x.md') throw new Error('missing edit ticket');
    await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['dest', b]);
    await projector.drain();
    expect(text('b/x.md')).toBe(hold === 'busy' ? 'x base edited' : 'x base');

    await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [c, page.docId]);
    await page.append(' then c');
    await other.append(' edited');
    await projector.drain();
    expect({
      movedOut: text('c/x.md'),
      recorded: text('b/x.md'),
      other: text('c/other.md'),
    }).toEqual(
      hold === 'busy'
        ? { movedOut: 'x base edited then c', recorded: 'absent', other: 'other base edited' }
        : { movedOut: 'absent', recorded: 'x base', other: 'other base edited' },
    );

    busy.clear();
    fileHeld = false;
    await other.append(' after');
    const released = await projector.drain();
    const after = await projector.drain();

    expect({
      conflicts: [...released.conflicts, ...after.conflicts],
      held: heldFoldersOf(after),
      pending: await LocalProjectionJournal.pending(db, binding),
      editSettled: await LocalProjectionJournal.isSettled(db, edit),
      rootEntries: readdirSync(root).sort(),
      dest: readdirSync(join(root, 'dest')).sort(),
      page: text('c/x.md'),
      other: text('c/other.md'),
      writtenUnderNewName: writesFor(join(root, 'dest', 'x.md')),
    }).toEqual({
      conflicts: [],
      held: [],
      pending: [],
      editSettled: true,
      rootEntries: ['c', 'dest'],
      dest: ['keep.md'],
      page: 'x base edited then c',
      other: 'other base edited after',
      writtenUnderNewName: [],
    });
  },
);

test.each(['the next pass', 'a restart'] as const)(
  "a save older than its page's recorded file, left by a targeted pass, is retired by %s without being written",
  async (when) => {
    const d = await makeFolder('d');
    await (await makeEditor('keep', d)).append('in d');
    const c = await makeFolder('c');
    const other = await makeEditor('other', c);
    await other.append('other base');
    const page = await makeEditor('x');
    await page.append('x base');
    await projector.drain();
    await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [d, page.docId]);
    await page.append(' in d');
    await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [c, page.docId]);
    await page.append(' then c');
    expect(await projector.drain({ skip: (relPath) => relPath === 'd/x.md' })).toMatchObject({
      conflicts: [],
    });
    const behind = await LocalProjectionJournal.pending(db, binding);
    expect({
      behind: behind.map(({ relPath }) => relPath),
      page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
    }).toEqual({ behind: ['d/x.md', 'd/x.md'], page: 'x base in d then c' });
    madeOrWritten.length = 0;

    await other.append(' edited');
    const next =
      when === 'a restart'
        ? new LocalProjector({ db, bindingId: binding, folder: root })
        : projector;
    const pass = await next.drain();

    expect({
      conflicts: pass.conflicts,
      pending: await LocalProjectionJournal.pending(db, binding),
      retired: (
        await db.query<{ settled_at: number | null; superseded_by: number | null }>(
          `SELECT settled_at, superseded_by FROM local_projection_obligations
          WHERE operation_id IN (?, ?) ORDER BY operation_id`,
          behind.map(({ operationId }) => operationId),
        )
      ).rows.map(({ settled_at, superseded_by }) => settled_at === null && superseded_by !== null),
      d: readdirSync(join(root, 'd')).sort(),
      page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
      other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
      written: writesFor(join(root, 'd', 'x.md')),
    }).toEqual({
      conflicts: [],
      pending: [],
      retired: [true, true],
      d: ['keep.md'],
      page: 'x base in d then c',
      other: 'other base edited',
      written: [],
    });
  },
);

async function twoSavesLeftBehindTheMapping(name: string, stale: string) {
  const d = await makeFolder('d');
  await (await makeEditor('keep', d)).append('in d');
  const c = await makeFolder('c');
  const other = await makeEditor('other', c);
  await other.append('other base');
  const page = await makeEditor('x');
  await page.append('x base');
  await projector.drain();
  await db.query('UPDATE docs SET parent_folder_id = ?, name = ? WHERE doc_id = ?', [
    stale.startsWith('d/') ? d : null,
    `${name}.md`,
    page.docId,
  ]);
  await page.append(' held');
  await db.query('UPDATE docs SET parent_folder_id = ?, name = ? WHERE doc_id = ?', [
    c,
    'x.md',
    page.docId,
  ]);
  await page.append(' then c');
  expect(await projector.drain({ skip: (relPath) => relPath === stale })).toMatchObject({
    conflicts: [],
  });
  const behind = await LocalProjectionJournal.pending(db, binding);
  expect(behind.map(({ relPath }) => relPath)).toEqual([stale, stale]);
  madeOrWritten.length = 0;
  return {
    page,
    other,
    retired: async () =>
      (
        await db.query<{ settled_at: number | null; superseded_by: number | null }>(
          `SELECT settled_at, superseded_by FROM local_projection_obligations
          WHERE operation_id IN (?, ?) ORDER BY operation_id`,
          behind.map(({ operationId }) => operationId),
        )
      ).rows.map(({ settled_at, superseded_by }) => settled_at === null && superseded_by !== null),
    writtenAtStalePath: () => writesFor(join(root, stale)),
  };
}

test.each([
  {
    hold: 'a file where its folder belongs',
    name: 'x',
    stale: 'd/x.md',
    holding: 'd',
    held: 'not a directory',
    later: 'once the hold lifts',
    place: () => {
      renameSync(join(root, 'd'), join(root, 'elsewhere'));
      writeFileSync(join(root, 'd'), 'not a directory');
    },
    lift: () => {
      rmSync(join(root, 'd'));
      renameSync(join(root, 'elsewhere'), join(root, 'd'));
    },
  },
  {
    hold: 'a folder at its file',
    name: 'x',
    stale: 'd/x.md',
    holding: 'd/x.md',
    held: ['inner.md'],
    later: 'once the hold lifts',
    place: () => {
      mkdirSync(join(root, 'd', 'x.md'));
      writeFileSync(join(root, 'd', 'x.md', 'inner.md'), 'inner');
    },
    lift: () => rmSync(join(root, 'd', 'x.md'), { recursive: true }),
  },
  {
    hold: 'a name this computer cannot keep',
    name: 'no\\te',
    stale: 'no\\te.md',
    holding: 'no\\te.md',
    held: 'absent',
    later: 'with the name still held',
    place: () => undefined,
    lift: () => undefined,
  },
] as const)(
  "a save older than its page's recorded file, held by $hold, is retired by the next pass without being written, and a later pass $later writes nothing there and leaves nothing pending",
  async ({ name, stale, holding, held, place, lift }) => {
    const { other, retired, writtenAtStalePath } = await twoSavesLeftBehindTheMapping(name, stale);
    place();

    await other.append(' edited');
    const pass = await projector.drain();

    expect({
      conflicts: pass.conflicts,
      pending: await LocalProjectionJournal.pending(db, binding),
      retired: await retired(),
      held: diskAt(holding),
      page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
      other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
      writtenAtStalePath: writtenAtStalePath(),
    }).toEqual({
      conflicts: [],
      pending: [],
      retired: [true, true],
      held,
      page: 'x base held then c',
      other: 'other base edited',
      writtenAtStalePath: [],
    });

    lift();
    await other.append(' again');
    const lifted = await projector.drain();

    expect({
      conflicts: lifted.conflicts,
      pending: await LocalProjectionJournal.pending(db, binding),
      d: diskAt('d'),
      stale: diskAt(stale),
      other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
      writtenAtStalePath: writtenAtStalePath(),
    }).toEqual({
      conflicts: [],
      pending: [],
      d: ['keep.md'],
      stale: 'absent',
      other: 'other base edited again',
      writtenAtStalePath: [],
    });
  },
);

test("a save older than its page's recorded file is retired by the next pass without being written while its page waits on a name another page holds", async () => {
  const { page, other, retired, writtenAtStalePath } = await twoSavesLeftBehindTheMapping(
    'x',
    'd/x.md',
  );
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['OTHER.md', page.docId]);

  await other.append(' edited');
  const pass = await projector.drain();

  expect({
    conflicts: pass.conflicts,
    heldNames: pass.heldNames,
    pending: (await LocalProjectionJournal.pending(db, binding)).map(({ relPath }) => relPath),
    retired: await retired(),
    c: diskAt('c'),
    d: diskAt('d'),
    page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
    other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
    writtenAtStalePath: writtenAtStalePath(),
  }).toEqual({
    conflicts: [],
    heldNames: [
      { relPath: 'c/OTHER.md', hazard: 'name-clash', kind: 'document', clashesWith: 'c/other.md' },
    ],
    pending: ['c/OTHER.md'],
    retired: [true, true],
    c: ['other.md', 'x.md'],
    d: ['keep.md'],
    page: 'x base held then c',
    other: 'other base edited',
    writtenAtStalePath: [],
  });
});

async function projectStoppedByAStaleSave(): Promise<{
  other: Awaited<ReturnType<typeof makeEditor>>;
  stale: { docId: string; operationId: number };
}> {
  const d = await makeFolder('d');
  await (await makeEditor('keep', d)).append('in d');
  const c = await makeFolder('c');
  const other = await makeEditor('other', c);
  await other.append('other base');
  await projector.drain();
  const page = await makeEditor('x', d);
  await page.append('x in d');
  await db.query(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF settled_at ON local_projection_obligations
    WHEN NEW.settled_at IS NOT NULL AND NEW.rel_path = 'd/x.md'
    BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
  await expect(projector.drain()).rejects.toThrow('settlement unavailable');
  await db.query('DROP TRIGGER interrupt_settlement');
  const stale = (await LocalProjectionJournal.pending(db, binding)).find(
    (ticket) => ticket.docId === page.docId,
  );
  if (stale === undefined) throw new Error('missing stale ticket');
  const workspaceId = `${binding}:${generation}:1`;
  const parkRecord = (from: string, to: string) =>
    db.query(
      'UPDATE pending_op SET op_id = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
      [to, workspaceId, page.docId, from],
    );
  await parkRecord(PUBLICATION_OP_ID, 'parked-publication');
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [c, page.docId]);
  await page.append(' then c');
  expect(await projector.drain({ skip: (relPath) => relPath === 'd/x.md' })).toMatchObject({
    conflicts: [],
  });
  await parkRecord('parked-publication', PUBLICATION_OP_ID);
  const record = await db.transaction((tx) =>
    CustodyStore.fromTransaction(tx).readPublication({ workspaceId, docId: page.docId }),
  );
  expect({
    record: record === null ? null : { relPath: record.relPath, seq: record.seq },
    stray: readFileSync(join(root, 'd', 'x.md'), 'utf8'),
    page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
  }).toEqual({
    record: { relPath: 'd/x.md', seq: stale.operationId },
    stray: 'x in d',
    page: 'x in d then c',
  });
  return { other, stale: { docId: page.docId, operationId: stale.operationId } };
}

async function expectFreedFromTheStaleSave(
  other: Awaited<ReturnType<typeof makeEditor>>,
  stale: { docId: string; operationId: number },
  pass: ProjectionPass,
  d: readonly string[],
): Promise<void> {
  const workspaceId = `${binding}:${generation}:1`;
  expect({
    conflicts: pass.conflicts,
    pending: await LocalProjectionJournal.pending(db, binding),
    record: await db.transaction((tx) =>
      CustodyStore.fromTransaction(tx).readPublication({ workspaceId, docId: stale.docId }),
    ),
    staleRow: (
      await db.query<{ settled_at: number | null; superseded_by: number | null }>(
        'SELECT settled_at, superseded_by FROM local_projection_obligations WHERE operation_id = ?',
        [stale.operationId],
      )
    ).rows.map(({ settled_at, superseded_by }) => ({
      settled: settled_at !== null,
      retired: superseded_by !== null,
    })),
    d: readdirSync(join(root, 'd')).sort(),
    page: readFileSync(join(root, 'c', 'x.md'), 'utf8'),
    other: readFileSync(join(root, 'c', 'other.md'), 'utf8'),
  }).toEqual({
    conflicts: [],
    pending: [],
    record: null,
    staleRow: [{ settled: false, retired: true }],
    d,
    page: 'x in d then c',
    other: 'other base and after',
  });
  await other.append(' again');
  expect((await projector.drain()).conflicts).toEqual([]);
  expect(readFileSync(join(root, 'c', 'other.md'), 'utf8')).toBe('other base and after again');
}

test("a project stopped by a save older than its page's recorded file recovers on the next pass, removing the copy that save wrote", async () => {
  const { other, stale } = await projectStoppedByAStaleSave();
  await other.append(' and after');
  const pass = await projector.drain();
  await expectFreedFromTheStaleSave(other, stale, pass, ['keep.md']);
});

test("a project stopped by a save older than its page's recorded file recovers on a restart, removing the copy that save wrote", async () => {
  const { other, stale } = await projectStoppedByAStaleSave();
  projector = new LocalProjector({ db, bindingId: binding, folder: root });
  expect((await projector.recoverOwnedPublications()).conflicts).toEqual([]);
  expect(existsSync(join(root, 'd', 'x.md'))).toBe(false);
  await other.append(' and after');
  const pass = await projector.drain();
  await expectFreedFromTheStaleSave(other, stale, pass, ['keep.md']);
});

test("a project stopped by a save older than its page's recorded file recovers and keeps that save's copy once something else changed it", async () => {
  const { other, stale } = await projectStoppedByAStaleSave();
  writeFileSync(join(root, 'd', 'x.md'), 'x changed by another app');
  madeOrWritten.length = 0;
  await other.append(' and after');
  const pass = await projector.drain();
  await expectFreedFromTheStaleSave(other, stale, pass, ['keep.md', 'x.md']);
  expect(readFileSync(join(root, 'd', 'x.md'), 'utf8')).toBe('x changed by another app');
  expect(writesFor(join(root, 'd', 'x.md'))).toEqual([]);
});

async function folderHostStoppedByAStaleSave() {
  const f = await folderSyncFixture({ third: true });
  await f.sync.reconcile();
  const workspaceId = `${f.bindingId}:${f.generation}:1`;
  const page = f.docId('a');
  await f.moveDocExec(storedDocumentPath('a/doc.md'), storedDocumentPath('b/moved.md'));
  await f.db.query(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF settled_at ON local_projection_obligations
    WHEN NEW.settled_at IS NOT NULL AND NEW.rel_path = 'b/moved.md'
    BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
  await expect(f.projector.drain()).rejects.toThrow('settlement unavailable');
  await f.db.query('DROP TRIGGER interrupt_settlement');
  const stale = (await f.obligations('a')).at(-1);
  if (stale === undefined) throw new Error('missing stale ticket');
  const parkRecord = (from: string, to: string) =>
    f.db.query(
      'UPDATE pending_op SET op_id = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
      [to, workspaceId, page, from],
    );
  await parkRecord(PUBLICATION_OP_ID, 'parked-publication');
  await f.moveDocExec(storedDocumentPath('b/moved.md'), storedDocumentPath('c/moved.md'));
  expect(await f.projector.drain({ skip: (relPath) => relPath === 'b/moved.md' })).toMatchObject({
    conflicts: [],
  });
  await parkRecord('parked-publication', PUBLICATION_OP_ID);
  const record = await f.publication('a');
  expect({
    record: record === null ? null : { relPath: record.relPath, seq: record.seq },
    mapping: (await f.mapping('a'))?.relPath,
    stray: f.disk('b/moved.md'),
    page: f.disk('c/moved.md'),
  }).toEqual({
    record: { relPath: 'b/moved.md', seq: stale.operation_id },
    mapping: 'c/moved.md',
    stray: 'a base\n',
    page: 'a base\n',
  });
  if (record === null) throw new Error('missing stopped publication');
  return {
    f,
    stale: stale.operation_id,
    strayAside: join(f.folder, publicationArtifactPath('b/moved.md', record, 'aside')),
  };
}

test.each([
  {
    change: 'its file is moved on disk',
    landsAt: 'c/renamed.md',
    text: 'a base\n',
    beforePass: async (f: Awaited<ReturnType<typeof folderSyncFixture>>) => {
      renameSync(join(f.folder, 'c', 'moved.md'), join(f.folder, 'c', 'renamed.md'));
    },
  },
  {
    change: 'an outside edit to its file is taken in before an agent write',
    landsAt: 'c/moved.md',
    text: 'a edited outside\n',
    beforePass: async (f: Awaited<ReturnType<typeof folderSyncFixture>>) => {
      writeFileSync(join(f.folder, 'c', 'moved.md'), 'a edited outside\n');
      expect(
        await f.sync.takeInBeforeAgentWrite(storedDocumentPath('c/moved.md'), 5000),
      ).toMatchObject({
        kind: 'taken-in',
      });
      const mapped = (
        await f.db.query<{ seq: number }>(
          'SELECT seq FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?',
          [`${f.bindingId}:${f.generation}:1`, f.docId('a')],
        )
      ).rows[0]?.seq;
      expect({
        record: (await f.publication('a'))?.relPath,
        mappingSettled: (await f.obligations('a')).find((row) => row.operation_id === mapped)
          ?.settled_at,
      }).toEqual({ record: 'b/moved.md', mappingSettled: null });
    },
  },
])(
  "a folder host stopped by a save older than its page's recorded file runs full passes again after $change, removing the copy that save wrote",
  async ({ landsAt, text, beforePass }) => {
    const { f, stale, strayAside } = await folderHostStoppedByAStaleSave();
    await beforePass(f);
    madeOrWritten.length = 0;

    const first = await f.sync.reconcile();
    await f.edit('b', 'b edited after\n');
    const second = await f.sync.reconcile();

    expect({
      conflicts: [...first.conflicts, ...second.conflicts],
      projection: [...first.projection.conflicts, ...second.projection.conflicts],
      record: await f.publication('a'),
      staleRow: (await f.obligations('a'))
        .filter((row) => row.operation_id === stale)
        .map((row) => ({ settled: row.settled_at !== null, retired: row.superseded_by !== null })),
      pending: await LocalProjectionJournal.pending(f.db, f.bindingId),
      mapping: (await f.mapping('a'))?.relPath,
      b: readdirSync(join(f.folder, 'b')).sort(),
      page: f.disk(landsAt),
      other: f.disk('b/doc.md'),
      writtenAtStalePath: writesFor(join(f.folder, 'b', 'moved.md')),
    }).toEqual({
      conflicts: [],
      projection: [],
      record: null,
      staleRow: [{ settled: false, retired: true }],
      pending: [],
      mapping: landsAt,
      b: ['doc.md'],
      page: text,
      other: 'b edited after\n',
      writtenAtStalePath: [strayAside],
    });
  },
);

test("a folder host stopped by a save older than its page's recorded file, whose page is edited and moved back to that save's path before the next pass, removes the copy that save wrote and lands the edit there", async () => {
  const { f, stale } = await folderHostStoppedByAStaleSave();
  await f.edit('a', 'a edited in c\n');
  await f.moveDocExec(storedDocumentPath('c/moved.md'), storedDocumentPath('b/moved.md'));

  const first = await f.sync.reconcile();
  await f.edit('b', 'b edited after\n');
  const second = await f.sync.reconcile();

  expect({
    conflicts: [...first.conflicts, ...second.conflicts],
    projection: [...first.projection.conflicts, ...second.projection.conflicts],
    outsideFileHolds: [
      ...(first.projection.outsideFileHolds ?? []),
      ...(second.projection.outsideFileHolds ?? []),
    ],
    record: await f.publication('a'),
    staleRow: (await f.obligations('a'))
      .filter((row) => row.operation_id === stale)
      .map((row) => ({ settled: row.settled_at !== null, retired: row.superseded_by !== null })),
    pending: await LocalProjectionJournal.pending(f.db, f.bindingId),
    mapping: (await f.mapping('a'))?.relPath,
    pages: (
      await f.db.query<{ name: string }>(
        `SELECT folders.name || '/' || docs.name AS name FROM docs
        JOIN folders ON folders.folder_id = docs.parent_folder_id
        WHERE docs.deleted_at IS NULL ORDER BY name`,
      )
    ).rows.map(({ name }) => name),
    b: readdirSync(join(f.folder, 'b')).sort(),
    c: readdirSync(join(f.folder, 'c')).sort(),
    page: f.disk('b/moved.md'),
    other: f.disk('b/doc.md'),
  }).toEqual({
    conflicts: [],
    projection: [],
    outsideFileHolds: [],
    record: null,
    staleRow: [{ settled: false, retired: true }],
    pending: [],
    mapping: 'b/moved.md',
    pages: ['b/doc.md', 'b/moved.md', 'c/doc.md'],
    b: ['doc.md', 'moved.md'],
    c: ['doc.md'],
    page: 'a edited in c\n',
    other: 'b edited after\n',
  });
});

test('in the folder host, a page moved into a child folder and then its parent renamed in the app, both before the next pass, leaves nothing at the old name', async () => {
  const f = await folderSyncFixture({ nested: true });
  await f.sync.reconcile();
  madeOrWritten.length = 0;

  await f.moveDocExec(storedDocumentPath('b/doc.md'), storedDocumentPath('a/x/moved.md'));
  await f.edit('b', 'b edited after the move\n');
  await f.renameFolderExec('a', 'dest');
  const pass = await f.sync.reconcile();

  expect({
    conflicts: pass.conflicts,
    projection: pass.projection.conflicts,
    old: existsSync(join(f.folder, 'a')),
    renamed: readdirSync(join(f.folder, 'dest', 'x')).sort(),
    moved: f.disk('dest/x/moved.md'),
    writtenAtOldName: madeOrWritten.filter((path) => path.startsWith(join(f.folder, 'a', ''))),
  }).toEqual({
    conflicts: [],
    projection: [],
    old: false,
    renamed: ['doc.md', 'moved.md'],
    moved: 'b edited after the move\n',
    writtenAtOldName: [],
  });
});

test('a renamed folder whose new name is the directory another waiting folder still records stays held instead of taking it, and lands once that folder has moved on', async () => {
  const other = await makeFolder('moved');
  const renamed = await makeFolder('sub');
  await projector.drain();
  const otherDirectory = inodeOf(join(root, 'moved'));
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['hh', other]);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', renamed]);
  const resident = await makeFolder('sub');
  await (await makeEditor('notes', resident)).append('notes');
  let holding = true;
  const warnings: unknown[] = [];
  const waiting = new LocalProjector({
    db,
    bindingId: binding,
    folder: root,
    holdPublication: (relPath) => holding && relPath === 'hh',
    logger: { warn: (record: unknown) => warnings.push(record) },
  });

  const held = await waiting.drain();

  expect({
    heldFolders: heldFoldersOf(held).map(({ relPath, reason, ...hold }) => ({
      relPath,
      reason,
      failure: 'failure' in hold ? hold.failure : undefined,
    })),
    moved: inodeOf(join(root, 'moved')),
    warnings,
  }).toEqual({
    heldFolders: [
      {
        relPath: 'moved',
        reason: 'publication-failed',
        failure: {
          code: 'FOLDER_TARGET_TAKEN',
          message: 'Folder rename waits for another folder to move away from its new name',
          waitsOn: { kind: 'folder-moving-away', movingTo: 'hh' },
        },
      },
    ],
    moved: otherDirectory,
    warnings: [
      expect.objectContaining({
        folderId: renamed,
        relPath: 'moved',
        code: 'FOLDER_TARGET_TAKEN',
        err: expect.objectContaining({ folderId: other, livePath: 'hh' }),
      }),
    ],
  });

  holding = false;
  const pass = await waiting.drain();

  const listing = (relPath: string) =>
    existsSync(join(root, relPath)) ? readdirSync(join(root, relPath)).sort() : 'absent';
  expect({
    heldFolders: heldFoldersOf(pass),
    other: inodeOf(join(root, 'hh')),
    renamed: listing('moved'),
    renamedIsNew: inodeOf(join(root, 'moved')) !== otherDirectory,
    resident: listing('sub'),
  }).toEqual({
    heldFolders: [],
    other: otherDirectory,
    renamed: [],
    renamedIsNew: true,
    resident: ['notes.md'],
  });
});

async function renamedFolderWaitingToLeaveItsOldName(page?: string, folderId?: string) {
  const renamed = await makeFolder('sub', undefined, folderId);
  if (page !== undefined) await (await makeEditor(page, renamed)).append(`${page} text`);
  await projector.drain();
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', renamed]);
  const holding = new Set(['moved', ...(page === undefined ? [] : [`moved/${page}.md`])]);
  const waiting = new LocalProjector({
    db,
    bindingId: binding,
    folder: root,
    holdPublication: (relPath) => holding.has(relPath),
  });
  return { renamed, holding, waiting };
}

function onDisk(relPath: string): readonly string[] | 'absent' {
  return existsSync(join(root, relPath)) ? readdirSync(join(root, relPath)).sort() : 'absent';
}

test('a renamed folder whose old directory was replaced by hand lands once released when another folder lives at the old name with no record yet, which takes that directory and records it', async () => {
  const { renamed, holding, waiting } = await renamedFolderWaitingToLeaveItsOldName();
  replaceWithOriginalInside('sub', 'planted');
  const replacement = String(inodeOf(join(root, 'sub')));
  const resident = await makeFolder('sub');

  const held = await waiting.drain();

  expect({
    heldFolders: heldFoldersOf(held),
    renamed: (await mappingOf(renamed))?.rel_path,
    resident: (await mappingOf(resident))?.inode,
  }).toEqual({ heldFolders: [], renamed: 'sub', resident: replacement });

  holding.clear();
  const pass = await waiting.drain();

  expect({
    heldFolders: heldFoldersOf(pass),
    renamed: (await mappingOf(renamed))?.rel_path,
    resident: (await mappingOf(resident))?.rel_path,
    sub: onDisk('sub'),
    subDirectory: String(inodeOf(join(root, 'sub'))),
    moved: onDisk('moved'),
  }).toEqual({
    heldFolders: [],
    renamed: 'moved',
    resident: 'sub',
    sub: ['planted.txt'],
    subDirectory: replacement,
    moved: [],
  });
});

test('a renamed folder whose new name is projected before its old one lands in one pass when its old directory was replaced by hand and another folder with no record yet lives at the old name', async () => {
  const renamed = await makeFolder('sub');
  await projector.drain();
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['ab', renamed]);
  replaceWithOriginalInside('sub', 'planted');
  const resident = await makeFolder('sub');

  const pass = await projector.drain();

  expect({
    heldFolders: heldFoldersOf(pass),
    renamed: (await mappingOf(renamed))?.rel_path,
    resident: (await mappingOf(resident))?.rel_path,
    sub: onDisk('sub'),
    ab: onDisk('ab'),
  }).toEqual({
    heldFolders: [],
    renamed: 'ab',
    resident: 'sub',
    sub: ['planted.txt'],
    ab: [],
  });
});

const FIRST_FOLDER_ID = '00000000-0000-4000-8000-000000000000';
const LAST_FOLDER_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

test.each([
  { visited: 'the renamed folder', renamedId: FIRST_FOLDER_ID, residentId: LAST_FOLDER_ID },
  { visited: 'the living folder', renamedId: LAST_FOLDER_ID, residentId: FIRST_FOLDER_ID },
])(
  'a renamed folder stays at its old name without a hold of its own while the folder living in its old directory records a directory other than the one there now and is held as replaced there, when the pass visits $visited first',
  async ({ renamedId, residentId }) => {
    const { renamed, holding, waiting } = await renamedFolderWaitingToLeaveItsOldName(
      undefined,
      renamedId,
    );
    const resident = await makeFolder('sub', undefined, residentId);
    await (await makeEditor('notes', resident)).append('notes');
    await waiting.drain();
    replaceWithOriginalInside('sub', 'planted');

    holding.clear();
    await waiting.drain();
    const pass = await waiting.drain();

    expect({
      heldFolders: heldFoldersOf(pass),
      renamed: (await mappingOf(renamed))?.rel_path,
      resident: (await mappingOf(resident))?.rel_path,
      sub: onDisk('sub'),
      moved: onDisk('moved'),
    }).toEqual({
      heldFolders: [{ folderId: resident, relPath: 'sub', reason: 'folder-replaced' }],
      renamed: 'sub',
      resident: 'sub',
      sub: ['planted.txt'],
      moved: 'absent',
    });
  },
);

test('a renamed folder whose page is still recorded in its old directory stays held as replaced when that directory is replaced by hand, even with another folder living at the old name', async () => {
  const { renamed, holding, waiting } = await renamedFolderWaitingToLeaveItsOldName('doc');
  replaceWithOriginalInside('sub', 'planted');
  const resident = await makeFolder('sub');

  await waiting.drain();
  holding.clear();
  const pass = await waiting.drain();

  expect({
    heldFolders: heldFoldersOf(pass),
    renamed: (await mappingOf(renamed))?.rel_path,
    resident: await mappingOf(resident),
    sub: onDisk('sub'),
    original: readFileSync(join(root, 'sub-moved', 'doc.md'), 'utf8'),
    moved: onDisk('moved'),
  }).toEqual({
    heldFolders: [
      { folderId: renamed, relPath: 'sub', reason: 'folder-replaced' },
      { folderId: renamed, relPath: 'moved', reason: 'folder-replaced' },
    ],
    renamed: 'sub',
    resident: undefined,
    sub: ['planted.txt'],
    original: 'doc text',
    moved: 'absent',
  });
});
