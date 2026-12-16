import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger } from '@inkeep/openknowledge-server';
import { DEFAULT_SEAL_THRESHOLDS } from '@inkeep/openknowledge-sqlite-storage/doclog/archive-settings';
import { sealActivity } from '@inkeep/openknowledge-sqlite-storage/doclog/seal.test-helper';
import { applySealThresholds } from '@inkeep/openknowledge-sqlite-storage/doclog/seal-thresholds';
import { FenceTokenChangedError } from '@inkeep/openknowledge-sqlite-storage/lease/lease';
import { readBinaryPayload } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-runtime-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-runtime-state-'));
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

test('runtime startup imports and resumes offline changes without a cloud file-sync switch', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  };
  runtime = await openLocalBrainRuntime(options);
  const id = runtime.project.projectId;
  const docId = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id;
  await runtime.close();
  await writeFile(join(folder, 'note.md'), '\uFEFFoffline\r\n');
  runtime = await openLocalBrainRuntime(options);
  expect(runtime.project.projectId).toBe(id);
  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id).toBe(docId);
  expect((await runtime.project.db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual(
    [{ seq: 1 }, { seq: 2 }],
  );
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('\uFEFFoffline\r\n');
});

test('a page edited on disk after its import was verified opens with the edit once the brain is active', async () => {
  await writeFile(join(folder, 'note.md'), 'imported');
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase === 'verifying' && progress.total > 0 && progress.done === progress.total)
        writeFileSync(join(folder, 'note.md'), 'edited before activation');
    },
  });
  expect(
    (await runtime.project.db.query('SELECT state FROM local_projection_bindings')).rows,
  ).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('note.md'))).toBe(
    'edited before activation',
  );
  expect((await runtime.project.db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual(
    [{ seq: 1 }, { seq: 2 }],
  );
});

test('pages edited, added and removed while the import is checked leave the open succeeding, and each change lands once the brain is active', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'gone.md'), 'captured, then removed');
  let changed = false;
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase !== 'verifying' || changed) return;
      changed = true;
      writeFileSync(join(folder, 'note.md'), 'edited while checked');
      writeFileSync(join(folder, 'added.md'), 'added while checked');
      rmSync(join(folder, 'gone.md'));
    },
  });
  expect(changed).toBe(true);
  expect(
    (await runtime.project.db.query('SELECT state FROM local_projection_bindings')).rows,
  ).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('note.md'))).toBe('edited while checked');
  expect(await versionTexts(runtime, storedDocumentPath('note.md'))).toEqual([
    'captured',
    'edited while checked',
  ]);
  expect(await readThroughApp(runtime, storedDocumentPath('added.md'))).toBe('added while checked');
  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('gone.md'))).toBeUndefined();
});

test('a first open whose check finds a damaged stored copy fails naming the page and leaves its file as it was', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'other.md'), 'other');
  let damaged = false;
  const opening = openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase !== 'verifying' || damaged) return;
      damaged = true;
      const databases = readdirSync(stateRoot, { recursive: true, encoding: 'utf8' }).filter(
        (path) => basename(path) === 'project.sqlite',
      );
      expect(databases).toHaveLength(1);
      const database = new DatabaseSync(join(stateRoot, databases[0] ?? ''));
      try {
        database.exec(
          "UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = (SELECT doc_id FROM local_import_files WHERE rel_path = 'note.md')",
        );
      } finally {
        database.close();
      }
    },
  });

  await expect(opening).rejects.toThrow(
    "OpenKnowledge's copy of a file doesn't match the file, so the brain did not open: note.md (stored copy). Your files on disk are unchanged.",
  );
  expect(damaged).toBe(true);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('captured');
});

function checkLaterOptions() {
  return {
    folder,
    projectDir: folder,
    stateRoot,
    checkFirstImportLater: true as const,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  };
}

async function bindingStates(active: LocalBrainRuntime): Promise<unknown[]> {
  return (await active.project.db.query('SELECT state FROM local_projection_bindings')).rows;
}

test('a first open that checks its import later serves the captured pages before the check, and takes in a file edited meanwhile once the check passes', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  runtime = await openLocalBrainRuntime(checkLaterOptions());
  const check = runtime.firstImportCheck;
  expect(check).toBeDefined();
  expect(await bindingStates(runtime)).toEqual([{ state: 'preparing' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('note.md'))).toBe('captured');
  await writeFile(join(folder, 'note.md'), 'edited while the check waited');
  const phases = new Set<string>();
  await check?.finish((progress) => phases.add(progress.phase));
  expect([...phases]).toEqual(['verifying', 'activating']);
  expect(await bindingStates(runtime)).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('note.md'))).toBe(
    'edited while the check waited',
  );
});

test('a first import check that finds a damaged stored copy rejects with the page, leaves the brain unactivated, and still closes', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'other.md'), 'other');
  runtime = await openLocalBrainRuntime(checkLaterOptions());
  const databases = readdirSync(stateRoot, { recursive: true, encoding: 'utf8' }).filter(
    (path) => basename(path) === 'project.sqlite',
  );
  expect(databases).toHaveLength(1);
  const database = new DatabaseSync(join(stateRoot, databases[0] ?? ''));
  try {
    database.exec(
      "UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = (SELECT doc_id FROM local_import_files WHERE rel_path = 'note.md')",
    );
  } finally {
    database.close();
  }

  await expect(runtime.firstImportCheck?.finish()).rejects.toMatchObject({
    name: 'ImportCheckError',
    failures: [{ file: 'note.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  });
  expect(await bindingStates(runtime)).toEqual([{ state: 'preparing' }]);
  await runtime.close();
  runtime = undefined;
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('captured');
});

test('closing a brain part-way through its first import check stops the check, and the next open checks it again and activates', async () => {
  for (let i = 0; i < 20; i++) await writeFile(join(folder, `page-${i}.md`), `page ${i}`);
  runtime = await openLocalBrainRuntime(checkLaterOptions());
  const active = runtime;
  let closing: Promise<void> | undefined;
  let checkedWhenClosed = 0;
  const finishing = active.firstImportCheck?.finish((progress) => {
    if (progress.phase !== 'verifying' || progress.done < 5 || closing !== undefined) return;
    checkedWhenClosed = progress.done;
    closing = active.close();
  });

  await expect(finishing).rejects.toThrow(
    'The local project closed before its first import check finished',
  );
  await closing;
  runtime = undefined;
  expect(checkedWhenClosed).toBe(5);
  runtime = await openLocalBrainRuntime({
    ...checkLaterOptions(),
    checkFirstImportLater: undefined,
  });
  expect(runtime.firstImportCheck).toBeUndefined();
  expect(await bindingStates(runtime)).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('page-19.md'))).toBe('page 19');
});

test('a page that keeps changing through the whole import check still lets the brain open with its last text', async () => {
  for (let i = 0; i < 10; i++) await writeFile(join(folder, `page-${i}.md`), `page ${i}`);
  await writeFile(join(folder, 'churn.md'), 'captured');
  let edits = 0;
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase !== 'verifying') return;
      edits += 1;
      writeFileSync(join(folder, 'churn.md'), `edit ${edits}`);
    },
  });
  expect(edits).toBeGreaterThan(10);
  expect(
    (await runtime.project.db.query('SELECT state FROM local_projection_bindings')).rows,
  ).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('churn.md'))).toBe(`edit ${edits}`);
  expect(await readThroughApp(runtime, storedDocumentPath('page-9.md'))).toBe('page 9');
});

test('a page removed while the import check walks the folder leaves the open succeeding without it', async () => {
  for (let i = 0; i < 40; i++)
    await writeFile(join(folder, `page-${String(i).padStart(2, '0')}.md`), `page ${i}`);
  let removed = false;
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase !== 'verifying' || progress.done !== 1 || removed) return;
      removed = true;
      rmSync(join(folder, 'page-39.md'));
    },
  });
  expect(removed).toBe(true);
  expect(
    (await runtime.project.db.query('SELECT state FROM local_projection_bindings')).rows,
  ).toEqual([{ state: 'active' }]);
  expect(
    runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('page-39.md')),
  ).toBeUndefined();
  expect(await readThroughApp(runtime, storedDocumentPath('page-38.md'))).toBe('page 38');
});

const capturePage = (i: number) => `page-${String(i).padStart(3, '0')}.md`;

const onReadAgain = (react: (fields: object) => void) => {
  const info = vi.spyOn(getLogger('local-brain'), 'info').mockImplementation((...args) => {
    const [fields] = args;
    if (typeof fields === 'object' && fields !== null && 'attempt' in fields) react(fields);
  });
  onTestFinished(() => info.mockRestore());
};

test('a folder changed once while the import reads it still opens, storing again only the page that changed, with progress that never runs back', async () => {
  for (let i = 0; i < 300; i++) await writeFile(join(folder, capturePage(i)), `page ${i}`);
  const readsAgain: object[] = [];
  onReadAgain((fields) => readsAgain.push(fields));
  const progress: { phase: string; done: number; total: number }[] = [];
  let changed = false;
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (event) => {
      progress.push(event);
      if (event.phase !== 'importing' || changed) return;
      changed = true;
      writeFileSync(join(folder, capturePage(0)), 'edited while read');
      rmSync(join(folder, capturePage(299)));
    },
  });
  expect(readsAgain).toEqual([
    expect.objectContaining({ projectId: runtime.project.projectId, attempt: 1 }),
  ]);
  expect(progress.filter((event) => event.phase === 'scanning')).toHaveLength(1);
  expect(progress.every((event) => event.done <= event.total)).toBe(true);
  const stored = progress.filter((event) => event.phase === 'importing').map(({ done }) => done);
  expect(stored).toEqual(stored.toSorted((a, b) => a - b));
  expect(stored.at(-1)).toBe(300);
  expect(
    (await runtime.project.db.query('SELECT state FROM local_projection_bindings')).rows,
  ).toEqual([{ state: 'active' }]);
  expect(await readThroughApp(runtime, storedDocumentPath('page-000.md'))).toBe(
    'edited while read',
  );
  expect(await readThroughApp(runtime, storedDocumentPath('page-298.md'))).toBe('page 298');
  expect(
    runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('page-299.md')),
  ).toBeUndefined();
});

test('a folder that changes on every read fails the first open after three reads, naming the page that vanished', async () => {
  for (let i = 0; i < 300; i++) await writeFile(join(folder, capturePage(i)), `page ${i}`);
  let reads = 0;
  let removed = false;
  const startRead = () => {
    reads += 1;
    removed = false;
    for (let i = 0; i < 100; i++)
      writeFileSync(join(folder, capturePage(i)), `page ${i}, read ${reads}`);
    writeFileSync(join(folder, capturePage(299)), `back for read ${reads}`);
  };
  onReadAgain(startRead);
  const opening = openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onImportProgress: (progress) => {
      if (progress.phase === 'scanning') startRead();
      if (progress.phase !== 'importing' || removed) return;
      removed = true;
      rmSync(join(folder, capturePage(299)));
    },
  });
  await expect(opening).rejects.toThrow(`Document removed during inventory: ${capturePage(299)}`);
  expect(reads).toBe(3);
});

test('an ignore rule written while the brain is open applies to the next pass', async () => {
  await writeFile(join(folder, 'note.md'), 'note');
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  await writeFile(join(folder, '.gitignore'), 'secret.md\n');
  await writeFile(join(folder, 'secret.md'), 'secret');
  await writeFile(join(folder, 'shared.md'), 'shared');

  await runtime.files.reconcile();

  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('shared.md'))).toBeDefined();
  expect(
    runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('secret.md')),
  ).toBeUndefined();
});

test('an earlier folder with a locator moved while closed resumes its offline edits at the new location under the same identities', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  const optionsAt = (path: string) => ({
    folder: path,
    projectDir: path,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  runtime = await openLocalBrainRuntime(optionsAt(folder));
  const id = runtime.project.projectId;
  const docId = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id;
  expect(docId).toBeDefined();
  await runtime.close();
  const moved = `${folder}-moved`;
  onTestFinished(() => rm(moved, { recursive: true, force: true }));
  await useEarlierFolderLocator(folder);
  await rename(folder, moved);
  await writeFile(join(moved, 'note.md'), 'edited after the move');

  runtime = await openLocalBrainRuntime(optionsAt(moved));

  expect(runtime.project.projectId).toBe(id);
  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id).toBe(docId);
  expect((await runtime.project.db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual(
    [{ seq: 1 }, { seq: 2 }],
  );
  expect(await readFile(join(moved, 'note.md'), 'utf8')).toBe('edited after the move');
});

async function changeAfterCreation(path: string): Promise<void> {
  const { ctimeNs: created, mode } = await lstat(path, { bigint: true });
  const deadline = Date.now() + 5_000;
  while ((await lstat(path, { bigint: true })).ctimeNs === created) {
    if (Date.now() > deadline) throw new Error(`The change time of ${path} did not move`);
    await new Promise((resolve) => setTimeout(resolve, 1));
    await chmod(path, Number(mode & 0o7777n));
  }
}

async function restoreNestedFolders(backupKind: 'earlier locator' | 'notes only') {
  await mkdir(join(folder, 'guides', 'deep'), { recursive: true });
  await writeFile(join(folder, 'guides', 'deep', 'note.md'), 'first');
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  };
  runtime = await openLocalBrainRuntime(options);
  const docId = runtime.storage.docRegistry.lookupForLoad(
    storedDocumentPath('guides/deep/note.md'),
  )?.id;
  expect(docId).toBeDefined();
  const projected = async (open: LocalBrainRuntime) =>
    (
      await open.project.db.query<{
        rel_path: string;
        device: string;
        inode: string;
        birth: string | null;
      }>('SELECT rel_path, device, inode, birth FROM local_projected_folders ORDER BY rel_path')
    ).rows;
  expect((await projected(runtime)).map((row) => row.rel_path)).toEqual(['guides', 'guides/deep']);
  const root = runtime.project.folder;
  const projectId = runtime.project.projectId;
  await runtime.close();
  const backup = `${root}-backup`;
  const lost = `${root}-lost`;
  onTestFinished(() => rm(backup, { recursive: true, force: true }));
  onTestFinished(() => rm(lost, { recursive: true, force: true }));
  if (backupKind === 'earlier locator') await useEarlierFolderLocator(root);
  await cp(root, backup, { recursive: true });
  await rename(root, lost);
  await cp(backup, root, { recursive: true });
  await rm(lost, { recursive: true });
  await writeFile(join(root, 'guides', 'deep', 'note.md'), 'restored then edited');
  await changeAfterCreation(root);

  runtime = await openLocalBrainRuntime(options);

  const restoredId = runtime.storage.docRegistry.lookupForLoad(
    storedDocumentPath('guides/deep/note.md'),
  )?.id;
  expect(restoredId).toBeDefined();
  expect(await readFile(join(root, 'guides', 'deep', 'note.md'), 'utf8')).toBe(
    'restored then edited',
  );
  const identities = await Promise.all(
    ['guides', 'guides/deep'].map(async (relPath) => {
      const stat = await lstat(join(root, relPath), { bigint: true });
      return {
        rel_path: relPath,
        device: String(stat.dev),
        inode: String(stat.ino),
        birth:
          process.platform === 'linux' && stat.birthtimeNs > 0n ? String(stat.birthtimeNs) : null,
      };
    }),
  );
  expect(await projected(runtime)).toEqual(identities);
  const pass = await runtime.files.reconcile();
  expect(pass.projection.conflicts).toEqual([]);
  return { projectId, docId, restoredProjectId: runtime.project.projectId, restoredId };
}

test('nested folders restored with an earlier locator keep their brain and document IDs', async () => {
  const result = await restoreNestedFolders('earlier locator');
  expect(result.restoredProjectId).toBe(result.projectId);
  expect(result.restoredId).toBe(result.docId);
});

test('nested folders restored from notes alone project into a new brain at the old path', async () => {
  const result = await restoreNestedFolders('notes only');
  expect(result.restoredProjectId).not.toBe(result.projectId);
  expect(result.restoredId).not.toBe(result.docId);
});

test('a local brain seals nothing and keeps every log row although its documents are due for a seal', async () => {
  await writeFile(join(folder, 'large.md'), 'x'.repeat(1_200_000));
  await writeFile(join(folder, 'small.md'), 'small');
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  };
  runtime = await openLocalBrainRuntime(options);
  await runtime.close();
  await writeFile(join(folder, 'large.md'), 'y'.repeat(1_200_000));
  runtime = await openLocalBrainRuntime(options);

  expect(runtime.storage.archive.mode).toBe('off');
  await runtime.project.db.transaction((tx) => applySealThresholds(tx, DEFAULT_SEAL_THRESHOLDS));
  const activity = await sealActivity(runtime.project.db, Date.now() + 2 * 24 * 60 * 60 * 1000);
  expect(activity).toEqual({
    dueDocs: 2,
    logRows: activity.headRows,
    headRows: 3,
    archivedThrough: 0,
    attempts: 0,
    objects: 0,
    timelines: 0,
    retries: 0,
  });
});

test('runtime reopens a folder whose previous holder died without releasing its lease', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  const errors: unknown[] = [];
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      errors.push(error);
    },
  };
  runtime = await openLocalBrainRuntime(options);
  const leaseKey = runtime.project.projectId;
  const { rows: leases } = await runtime.project.db.query<{ fence_token: number }>(
    'SELECT fence_token FROM leases WHERE lease_key = $1',
    [leaseKey],
  );
  expect(leases).toHaveLength(1);
  const held = Number(leases[0]?.fence_token);
  onTestFinished(() => {
    for (const error of errors) {
      expect(error).toBeInstanceOf(FenceTokenChangedError);
      expect(error).toMatchObject({ leaseKey, held, current: held + 1 });
    }
  });
  await runtime.files.reconcile();
  expect(errors).toEqual([]);
  await runtime.project.db.query(
    `UPDATE leases SET holder_id = 'crashed-holder', fence_token = fence_token + 1, expires_at = $1`,
    [Date.now() + 3_600_000],
  );
  runtime.files.nudge();
  await runtime.close();
  expect(errors).not.toHaveLength(0);
  runtime = await openLocalBrainRuntime(options);
  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeDefined();
  const { rows } = await runtime.project.db.query<{ holder_id: string }>(
    'SELECT holder_id FROM leases',
  );
  expect(rows.map((row) => row.holder_id)).not.toContain('crashed-holder');
  await expect(openLocalBrainRuntime(options)).rejects.toThrow('already held');
});

test('runtime file edits reach a loaded document through committed persistence with no double append', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  const residents = new Map<DocumentPath, Y.Doc>();
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async (name) => residents.get(name),
    invalidateResident: async (name) => {
      residents.get(name)?.destroy();
      residents.delete(name);
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: storedDocumentPath('note.md'),
  } as unknown as LoadPayload);
  residents.set(storedDocumentPath('note.md'), document);
  try {
    await writeFile(join(folder, 'note.md'), 'external edit');
    await runtime.files.reconcile();
    expect(document.getText('source').toString()).toBe('external edit');
    await runtime.files.reconcile();
    expect((await runtime.project.db.query('SELECT seq FROM doc_updates')).rows).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await runtime.close();
    document.destroy();
  }
});

test('an app-side write reaches disk on its own, well ahead of the periodic sync interval', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  const residents = new Map<DocumentPath, Y.Doc>();
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async (name) => residents.get(name),
    invalidateResident: async (name) => {
      residents.get(name)?.destroy();
      residents.delete(name);
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: storedDocumentPath('note.md'),
  } as unknown as LoadPayload);
  residents.set(storedDocumentPath('note.md'), document);
  try {
    const startedAt = Date.now();
    await runtime.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'latency-probe' },
      documentName: storedDocumentPath('note.md'),
      attribution: { actor: 'agent-latency-probe', session: 'latency', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, 'written by the app');
      },
    });
    await expect
      .poll(() => readFile(join(folder, 'note.md'), 'utf8'), { timeout: 2_500, interval: 50 })
      .toBe('written by the app');
    expect(Date.now() - startedAt).toBeLessThan(2_500);
    expect(errors).toEqual([]);
  } finally {
    await runtime.close();
    document.destroy();
  }
});

async function writeThroughApp(active: LocalBrainRuntime, name: DocumentPath, content: string) {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: name,
  } as unknown as LoadPayload);
  try {
    await active.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'shadow-probe' },
      documentName: name,
      attribution: { actor: 'agent-shadow-probe', session: 'shadow', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, content);
      },
    });
  } finally {
    document.destroy();
  }
}

test('a same-stem markdown and mdx pair never holds back the projection of other documents', async () => {
  await writeFile(join(folder, 'note.md'), 'markdown sibling');
  await writeFile(join(folder, 'note.mdx'), 'mdx owner');
  await writeFile(join(folder, 'third.md'), 'third before');
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
  });
  const pass = await runtime.files.reconcile();
  expect(pass).toMatchObject({ namespaceChanges: [], conflicts: [], shadowed: ['note.md'] });
  expect(pass.projection).not.toBeNull();
  const owner = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.mdx'));
  expect(owner && runtime.storage.docRegistry.pathForId(owner)).toBe('note.mdx');
  await writeThroughApp(runtime, storedDocumentPath('third.md'), 'third from the app');
  await expect
    .poll(() => readFile(join(folder, 'third.md'), 'utf8'), { timeout: 2_500, interval: 50 })
    .toBe('third from the app');
  expect(await runtime.files.reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    shadowed: ['note.md'],
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('markdown sibling');
  expect(await readFile(join(folder, 'note.mdx'), 'utf8')).toBe('mdx owner');
  expect(
    (
      await runtime.project.db.query(
        "SELECT rel_path, doc_id FROM recovery_version WHERE reason = 'shadowed-sibling'",
      )
    ).rows,
  ).toEqual([{ rel_path: 'note.md', doc_id: 'unmapped:note' }]);
  expect(errors).toEqual([]);
});

test('a shadowed sibling is reported once while it stays shadowed, and again after it reappears', async () => {
  const errors: unknown[] = [];
  await writeFile(join(folder, 'note.md'), 'markdown sibling');
  await writeFile(join(folder, 'note.mdx'), 'mdx owner');
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const reports = () =>
    warn.mock.calls.filter(
      ([fields]) =>
        typeof fields === 'object' &&
        fields !== null &&
        'outcome' in fields &&
        fields.outcome === 'shadowed-sibling',
    );
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
  });
  expect(await runtime.files.reconcile()).toMatchObject({ shadowed: ['note.md'] });
  expect(await runtime.files.reconcile()).toMatchObject({ shadowed: ['note.md'] });
  expect(reports()).toEqual([
    [
      {
        effective: 'note.mdx',
        shadowed: 'note.md',
        outcome: 'shadowed-sibling',
      },
      '"note.mdx" and "note.md" are both on disk; "note.mdx" wins. Rename or delete one to disambiguate.',
    ],
  ]);
  const markdown = await readFile(join(folder, 'note.md'));
  await rename(join(folder, 'note.md'), join(stateRoot, 'note.md'));
  expect(await runtime.files.reconcile()).toMatchObject({ shadowed: [] });
  await rename(join(stateRoot, 'note.md'), join(folder, 'note.md'));
  expect(await runtime.files.reconcile()).toMatchObject({ shadowed: ['note.md'] });
  expect(reports()).toHaveLength(2);
  expect(await readFile(join(folder, 'note.md'))).toEqual(markdown);
  expect(await readFile(join(folder, 'note.mdx'), 'utf8')).toBe('mdx owner');
  expect(errors).toEqual([]);
});

test('an mdx file appearing beside an adopted markdown document is shadowed, not adopted', async () => {
  await writeFile(join(folder, 'note.md'), 'adopted markdown');
  await writeFile(join(folder, 'third.md'), 'third before');
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
  });
  const owner = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  await writeFile(join(folder, 'note.mdx'), 'late mdx');
  const pass = await runtime.files.reconcile();
  expect(pass).toMatchObject({ namespaceChanges: [], conflicts: [], shadowed: ['note.mdx'] });
  expect(pass.projection).not.toBeNull();
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(owner);
  await writeThroughApp(runtime, storedDocumentPath('third.md'), 'third from the app');
  await expect
    .poll(() => readFile(join(folder, 'third.md'), 'utf8'), { timeout: 2_500, interval: 50 })
    .toBe('third from the app');
  await rm(join(folder, 'note.md'));
  await runtime.files.reconcile();
  expect(await runtime.files.reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    shadowed: [],
  });
  const adopted = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.mdx'));
  expect(adopted && runtime.storage.docRegistry.pathForId(adopted)).toBe('note.mdx');
  expect(errors).toEqual([]);
});

async function versionTexts(active: LocalBrainRuntime, name: DocumentPath): Promise<string[]> {
  const docId = String(active.storage.docRegistry.idForPath(name));
  return active.project.db.transaction((tx) => {
    const epoch = tx.query<{ epoch: string }>(
      'SELECT current_epoch AS epoch FROM docs WHERE doc_id = ?',
      [docId],
    ).rows[0]?.epoch;
    if (epoch === undefined) throw new Error(`no document named ${name}`);
    const replay = new Y.Doc();
    try {
      return tx
        .query<{ seq: number }>(
          'SELECT seq FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq',
          [docId, epoch],
        )
        .rows.map(({ seq }) => {
          Y.applyUpdate(replay, readBinaryPayload(tx, 'update', { docId, epoch, seq }));
          return replay.getText('source').toString();
        });
    } finally {
      replay.destroy();
    }
  });
}

async function readThroughApp(active: LocalBrainRuntime, name: DocumentPath): Promise<string> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  try {
    await active.storage.collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName: name,
    } as unknown as LoadPayload);
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

async function liveMappings(active: LocalBrainRuntime): Promise<string[]> {
  return (
    await active.project.db.query<{ rel_path: string }>(
      'SELECT m.rel_path FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE d.deleted_at IS NULL ORDER BY m.rel_path',
    )
  ).rows.map((row) => row.rel_path);
}

async function recoveredSiblings(active: LocalBrainRuntime): Promise<unknown[]> {
  return (
    await active.project.db.query(
      "SELECT rel_path FROM recovery_version WHERE reason = 'shadowed-sibling'",
    )
  ).rows;
}

describe.each([
  { text: storedDocumentPath('README'), page: storedDocumentPath('README.md') },
  { text: storedDocumentPath('test.py'), page: storedDocumentPath('test.py.md') },
  { text: storedDocumentPath('docs/LICENSE'), page: storedDocumentPath('docs/LICENSE.mdx') },
])('a text file $text beside the page $page', ({ text, page }) => {
  const textBytes = 'first line\r\n\tindented [[not-a-link]]\nno final newline';
  const pageSource = '# The page\n\nPage body.\n';

  async function open(
    errors: unknown[],
    invalidations: unknown[][] = [],
  ): Promise<LocalBrainRuntime> {
    return openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async (...args: unknown[]) => {
        invalidations.push(args);
      },
      onError: (error) => errors.push(error),
    });
  }

  beforeEach(async () => {
    await mkdir(join(folder, 'docs'), { recursive: true });
    await writeFile(join(folder, 'notes.md'), '# Notes\n');
  });

  test('a page appearing on disk takes the name and the text file stays a file with its bytes', async () => {
    await writeFile(join(folder, text), textBytes);
    const errors: unknown[] = [];
    const invalidations: unknown[][] = [];
    runtime = await open(errors, invalidations);
    const registry = runtime.storage.docRegistry;
    const textDoc = registry.idForPath(text);
    expect(textDoc && registry.pathForId(textDoc)).toBe(text);
    const released = registry.lookupForLoad(text);
    expect(released).toEqual({ id: textDoc, epoch: expect.any(String) });
    invalidations.length = 0;

    await writeFile(join(folder, page), pageSource);
    expect(await runtime.files.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
    expect(invalidations).toEqual([
      [text, { status: 'deleted-upstream' }, { docId: released?.id, epoch: released?.epoch }],
    ]);

    const owner = registry.idForPath(page);
    expect(owner).not.toBe(textDoc);
    expect(owner && registry.pathForId(owner)).toBe(page);
    expect(registry.idForPath(text)).toBeUndefined();
    expect(await readThroughApp(runtime, page)).toBe(pageSource);
    expect(await liveMappings(runtime)).toEqual(['notes.md', page].sort());
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
      shadowed: [],
    });
    expect(await readFile(join(folder, text), 'utf8')).toBe(textBytes);
    expect(await readFile(join(folder, page), 'utf8')).toBe(pageSource);
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a text file appearing on disk beside the page stays a file and the page keeps the name', async () => {
    await writeFile(join(folder, page), pageSource);
    const errors: unknown[] = [];
    runtime = await open(errors);
    const registry = runtime.storage.docRegistry;
    const pageDoc = registry.idForPath(page);
    expect(pageDoc && registry.pathForId(pageDoc)).toBe(page);

    await writeFile(join(folder, text), textBytes);
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
      shadowed: [],
    });
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
      shadowed: [],
    });

    expect(registry.idForPath(page)).toBe(pageDoc);
    expect(registry.idForPath(text)).toBeUndefined();
    expect(await readThroughApp(runtime, page)).toBe(pageSource);
    expect(await liveMappings(runtime)).toEqual(['notes.md', page].sort());
    expect(await readFile(join(folder, text), 'utf8')).toBe(textBytes);
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a page created while the text document exists takes the name and the text file keeps its bytes', async () => {
    await writeFile(join(folder, text), textBytes);
    const errors: unknown[] = [];
    const invalidations: unknown[][] = [];
    runtime = await open(errors, invalidations);
    const registry = runtime.storage.docRegistry;
    const textDoc = registry.idForPath(text);
    const released = registry.lookupForLoad(text);
    expect(released).toEqual({ id: textDoc, epoch: expect.any(String) });
    invalidations.length = 0;

    await runtime.files.releaseTextSiblingOf(page);
    expect(invalidations).toEqual([
      [text, { status: 'deleted-upstream' }, { docId: released?.id, epoch: released?.epoch }],
    ]);
    const created = await registry.create(page, {
      actor: 'test',
      session: 'create-page',
      summary: undefined,
    });
    expect(created).toMatchObject({ ok: true });
    await runtime.files.reconcile();

    const owner = registry.idForPath(page);
    expect(owner).not.toBe(textDoc);
    expect(owner && registry.pathForId(owner)).toBe(page);
    expect(registry.idForPath(text)).toBeUndefined();
    expect(await readFile(join(folder, text), 'utf8')).toBe(textBytes);
    await expect
      .poll(() => liveMappings(runtime as LocalBrainRuntime))
      .toEqual(['notes.md', page].sort());
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe.each([
  {
    text: storedDocumentPath('README'),
    page: storedDocumentPath('README.MD'),
    renamedPage: storedDocumentPath('NOTICE.MD'),
  },
  {
    text: storedDocumentPath('tools/test.py'),
    page: storedDocumentPath('tools/test.py.MdX'),
    renamedPage: storedDocumentPath('tools/result.py.MdX'),
  },
])('a text file $text beside the mixed-case page $page', ({ text, page, renamedPage }) => {
  const textBytes = '\uFEFFfirst line\r\n\tindented\nno final newline';
  const pageSource = '\uFEFF# The page\r\n\r\nPage body.\r\n';

  async function open(errors: unknown[]): Promise<LocalBrainRuntime> {
    return openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => errors.push(error),
    });
  }

  beforeEach(async () => {
    await mkdir(join(folder, 'tools'), { recursive: true });
    await writeFile(join(folder, 'notes.md'), '# Notes\n');
  });

  test('a page arriving after its text sibling takes its exact path', async () => {
    await writeFile(join(folder, text), textBytes);
    const errors: unknown[] = [];
    runtime = await open(errors);
    const registry = runtime.storage.docRegistry;
    const textDoc = registry.idForPath(text);
    expect(textDoc && registry.pathForId(textDoc)).toBe(text);

    await writeFile(join(folder, page), pageSource);
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
    });

    const owner = registry.idForPath(page);
    expect(owner).not.toBe(textDoc);
    expect(owner && registry.pathForId(owner)).toBe(page);
    expect(registry.idForPath(text)).toBeUndefined();
    expect(await readThroughApp(runtime, page)).toBe(pageSource);
    expect(await liveMappings(runtime)).toEqual(['notes.md', page].sort());
    expect(await readFile(join(folder, text))).toEqual(Buffer.from(textBytes));
    expect(await readFile(join(folder, page))).toEqual(Buffer.from(pageSource));
    const pageEntries = await readdir(join(folder, dirname(page)));
    expect(pageEntries).toContain(basename(page));
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a text sibling arriving after its page leaves the page at its exact physical path', async () => {
    await writeFile(join(folder, page), pageSource);
    const errors: unknown[] = [];
    runtime = await open(errors);
    const registry = runtime.storage.docRegistry;
    const pageDoc = registry.idForPath(page);
    expect(pageDoc && registry.pathForId(pageDoc)).toBe(page);

    await writeFile(join(folder, text), textBytes);
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
    });

    expect(registry.idForPath(page)).toBe(pageDoc);
    expect(registry.idForPath(text)).toBeUndefined();
    expect(await readThroughApp(runtime, page)).toBe(pageSource);
    expect(await liveMappings(runtime)).toEqual(['notes.md', page].sort());
    expect(await readFile(join(folder, text))).toEqual(Buffer.from(textBytes));
    expect(await readFile(join(folder, page))).toEqual(Buffer.from(pageSource));
    const pageEntries = await readdir(join(folder, dirname(page)));
    expect(pageEntries).toContain(basename(page));
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('an uppercase page renamed on disk retains its identity and exact destination casing', async () => {
    await writeFile(join(folder, page), pageSource);
    const errors: unknown[] = [];
    runtime = await open(errors);
    const registry = runtime.storage.docRegistry;
    const pageDoc = registry.idForPath(page);
    expect(pageDoc).toBeDefined();

    await rename(join(folder, page), join(folder, renamedPage));
    expect(await runtime.files.reconcile()).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
    });

    expect(registry.idForPath(page)).toBeUndefined();
    expect(registry.idForPath(renamedPage)).toBe(pageDoc);
    expect(pageDoc && registry.pathForId(pageDoc)).toBe(renamedPage);
    expect(await readThroughApp(runtime, renamedPage)).toBe(pageSource);
    expect(await liveMappings(runtime)).toEqual(['notes.md', renamedPage].sort());
    expect(await readFile(join(folder, renamedPage))).toEqual(Buffer.from(pageSource));
    const pageEntries = await readdir(join(folder, dirname(renamedPage)));
    expect(pageEntries).toContain(basename(renamedPage));
    expect(await recoveredSiblings(runtime)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test('file reconciliation waits for a Git operation and imports its result even when it fails', async () => {
  await writeFile(join(folder, 'note.md'), 'before git');
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
  });
  const active = runtime;
  let queued: Promise<unknown> | undefined;
  let reconciled = false;
  await expect(
    active.files.withFilesSettled(async () => {
      await writeFile(join(folder, 'note.md'), 'git result');
      queued = active.files.reconcile().then(() => {
        reconciled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(reconciled).toBe(false);
      throw new Error('git failed after changing files');
    }),
  ).rejects.toThrow('git failed after changing files');
  await queued;
  expect(reconciled).toBe(true);
  await expect
    .poll(() =>
      active.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    )
    .toMatchObject({ ok: true, content: 'git result' });
  expect(errors).toEqual([]);
});

test('external empty folders enter SQLite and stay deleted after reconciliation and restart', async () => {
  const errors: unknown[] = [];
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => errors.push(error),
  };
  await mkdir(join(folder, 'imported-empty'));
  runtime = await openLocalBrainRuntime(options);
  expect(runtime.storage.docRegistry.folderGraph().map((entry) => entry.path)).toContain(
    'imported-empty',
  );
  await mkdir(join(folder, 'new-empty'));
  await runtime.files.reconcile();
  expect(runtime.storage.docRegistry.folderGraph().map((entry) => entry.path)).toContain(
    'new-empty',
  );
  await rm(join(folder, 'new-empty'), { recursive: true });
  await runtime.files.reconcile();
  expect(runtime.storage.docRegistry.folderGraph().map((entry) => entry.path)).not.toContain(
    'new-empty',
  );
  await runtime.close();
  runtime = await openLocalBrainRuntime(options);
  expect(runtime.storage.docRegistry.folderGraph().map((entry) => entry.path)).not.toContain(
    'new-empty',
  );
  expect(errors).toEqual([]);
});

test.each(['note.md'])(
  'invalid UTF-8 at %s is captured and held while every other document keeps syncing',
  async (path) => {
    await writeFile(join(folder, 'note.md'), 'preserved');
    await writeFile(join(folder, 'third.md'), 'third before');
    const errors: unknown[] = [];
    const options = {
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error: unknown) => errors.push(error),
    };
    runtime = await openLocalBrainRuntime(options);
    const bytes = Buffer.from([0xff, 0xfe, 0x41]);
    await writeFile(join(folder, path), bytes);
    await writeFile(join(folder, 'outside.md'), 'created outside the app');
    await writeThroughApp(runtime, storedDocumentPath('third.md'), 'third from the app');
    const pass = await runtime.files.reconcile();
    expect(pass.projection).not.toBeNull();
    expect(pass.namespaceChanges).toEqual([]);
    expect(pass.conflicts).not.toEqual([]);
    const active = runtime;
    await expect
      .poll(() => readFile(join(folder, 'third.md'), 'utf8'), { timeout: 2_500, interval: 50 })
      .toBe('third from the app');
    expect(
      await active.storage.collaborationPersistence.readStoredHead(
        storedDocumentPath('outside.md'),
      ),
    ).toMatchObject({
      ok: true,
      content: 'created outside the app',
    });
    const captured = await runtime.project.db.query<{ bytes: Uint8Array }>(
      "SELECT bytes FROM recovery_version WHERE rel_path = ? AND reason = 'invalid-utf8'",
      [path],
    );
    expect(captured.rows).toHaveLength(1);
    const capturedVersion = captured.rows[0];
    if (!capturedVersion) throw new Error('Missing recovery version');
    expect(Buffer.from(capturedVersion.bytes)).toEqual(bytes);
    expect(await readFile(join(folder, path))).toEqual(bytes);
    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    ).toMatchObject({
      ok: true,
      content: 'preserved',
    });
    await runtime.close();
    runtime = await openLocalBrainRuntime(options);
    expect(await readFile(join(folder, path))).toEqual(bytes);
    await writeFile(join(folder, path), 'repaired');
    expect((await runtime.files.reconcile()).conflicts).toEqual([]);
    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath(path)),
    ).toMatchObject({ ok: true, content: 'repaired' });
    expect(errors).toEqual([]);
  },
);

test('a new Markdown file that is not UTF-8 stays a file while every other document keeps syncing, and becomes a page once repaired', async () => {
  await writeFile(join(folder, 'note.md'), 'preserved');
  await writeFile(join(folder, 'third.md'), 'third before');
  const errors: unknown[] = [];
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => errors.push(error),
  };
  runtime = await openLocalBrainRuntime(options);
  const bytes = Buffer.from([0xff, 0xfe, 0x41]);
  await writeFile(join(folder, 'new.md'), bytes);
  await writeFile(join(folder, 'outside.md'), 'created outside the app');
  await writeThroughApp(runtime, storedDocumentPath('third.md'), 'third from the app');
  const pass = await runtime.files.reconcile();
  expect(pass.conflicts).toEqual([]);
  const active = runtime;
  await expect
    .poll(() => readFile(join(folder, 'third.md'), 'utf8'), { timeout: 2_500, interval: 50 })
    .toBe('third from the app');
  expect(
    await active.storage.collaborationPersistence.readStoredHead(storedDocumentPath('outside.md')),
  ).toMatchObject({
    ok: true,
    content: 'created outside the app',
  });
  expect(active.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).toBeUndefined();
  expect(
    (
      await runtime.project.db.query(
        "SELECT bytes FROM recovery_version WHERE rel_path = 'new.md' AND reason = 'invalid-utf8'",
      )
    ).rows,
  ).toEqual([]);
  expect(await readFile(join(folder, 'new.md'))).toEqual(bytes);
  await runtime.close();
  runtime = await openLocalBrainRuntime(options);
  expect(await readFile(join(folder, 'new.md'))).toEqual(bytes);
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).toBeUndefined();
  await writeFile(join(folder, 'new.md'), 'repaired');
  expect((await runtime.files.reconcile()).conflicts).toEqual([]);
  expect(
    await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('new.md')),
  ).toMatchObject({
    ok: true,
    content: 'repaired',
  });
  expect(errors).toEqual([]);
});

test('recreating a deleted path creates a new identity and preserves the deleted history', async () => {
  await writeFile(join(folder, 'note.md'), 'original');
  const options = {
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  };
  runtime = await openLocalBrainRuntime(options);
  const original = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  if (!original) throw new Error('Missing original');
  await rm(join(folder, 'note.md'));
  await runtime.files.reconcile();
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  await writeFile(join(folder, 'note.md'), 'replacement');
  await runtime.files.reconcile();
  const replacement = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  expect(replacement).toBeDefined();
  expect(replacement?.id).not.toBe(original.id);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('replacement');
  expect(
    (
      await runtime.project.db.query('SELECT doc_id FROM doc_updates WHERE doc_id = ?', [
        original.id,
      ])
    ).rows,
  ).not.toEqual([]);
  await runtime.close();
  runtime = await openLocalBrainRuntime(options);
  expect(runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toEqual(
    replacement,
  );
  expect(
    await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
  ).toMatchObject({
    ok: true,
    content: 'replacement',
  });
});

test.each([
  ['new bytes', 'replacement'],
  ['the deleted bytes', 'original'],
])(
  'a file recreated with %s while its deletion is being published becomes a new document',
  async (_, recreated) => {
    await writeFile(join(folder, 'note.md'), 'original');
    let recreate: string | undefined;
    const errors: unknown[] = [];
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async (name) => {
        if (name !== 'note.md' || recreate === undefined) return;
        const content = recreate;
        recreate = undefined;
        await writeFile(join(folder, 'note.md'), content);
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    const original = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
    if (!original) throw new Error('Missing original');
    recreate = recreated;
    await rm(join(folder, 'note.md'));
    await runtime.files.reconcile();
    expect(recreate).toBeUndefined();
    await runtime.files.reconcile();
    const replacement = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
    expect(replacement?.id).toBeDefined();
    expect(replacement?.id).not.toBe(original.id);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(recreated);
    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    ).toMatchObject({
      ok: true,
      content: recreated,
    });
    expect(
      (
        await runtime.project.db.query(
          'SELECT doc_id FROM local_projection_obligations WHERE settled_at IS NULL AND superseded_by IS NULL',
        )
      ).rows,
    ).toEqual([]);
    expect((await runtime.project.db.query('SELECT doc_id FROM conflict_record')).rows).toEqual([]);
    expect(errors).toEqual([]);
  },
);

test('documents under tooling folders enter the catalog while machine-local state stays out', async () => {
  await mkdir(join(folder, '.openknowledge', 'local'), { recursive: true });
  await mkdir(join(folder, '.openknowledge', 'worktrees', 'checkout'), { recursive: true });
  await mkdir(join(folder, '.claude', 'skills', 'demo'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'notes.md'), '# raw note\n');
  await writeFile(join(folder, '.openknowledge', 'local', 'state.md'), '# local\n');
  await writeFile(
    join(folder, '.openknowledge', 'worktrees', 'checkout', 'README.md'),
    '# checkout\n',
  );
  await writeFile(join(folder, '.claude', 'skills', 'demo', 'SKILL.md'), '# demo skill\n');
  await writeFile(join(folder, 'note.md'), 'first');
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  const pass = await runtime.files.reconcile();
  expect(pass.namespaceChanges).toEqual([]);
  expect(pass.conflicts).toEqual([]);
  expect(pass.projection).not.toBeNull();
  expect([...runtime.storage.docRegistry.list()].sort()).toEqual([
    '.claude/skills/demo/SKILL.md',
    'note.md',
  ]);
  await mkdir(join(folder, '.claude', 'skills', 'later'), { recursive: true });
  await writeFile(join(folder, '.claude', 'skills', 'later', 'SKILL.md'), '# later skill\n');
  const again = await runtime.files.reconcile();
  expect(again.namespaceChanges).toEqual([]);
  expect(again.projection).not.toBeNull();
  expect([...runtime.storage.docRegistry.list()].sort()).toEqual([
    '.claude/skills/demo/SKILL.md',
    '.claude/skills/later/SKILL.md',
    'note.md',
  ]);
  expect(await readFile(join(folder, '.openknowledge', 'notes.md'), 'utf8')).toBe('# raw note\n');
});

test('a symlinked markdown file never holds back reconciliation or the projection of other documents', async () => {
  await writeFile(join(folder, 'target.md'), 'target body');
  await writeFile(join(folder, 'third.md'), 'third before');
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
  });
  await symlink('target.md', join(folder, 'alias.md'));
  const pass = await runtime.files.reconcile();
  expect(pass).toMatchObject({ namespaceChanges: [], conflicts: [] });
  expect(pass.projection).not.toBeNull();
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('alias.md'))).toBeUndefined();
  await writeThroughApp(runtime, storedDocumentPath('third.md'), 'third from the app');
  await expect
    .poll(() => readFile(join(folder, 'third.md'), 'utf8'), { timeout: 2_500, interval: 50 })
    .toBe('third from the app');
  expect((await lstat(join(folder, 'alias.md'))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(folder, 'alias.md'), 'utf8')).toBe('target body');
  expect(errors).toEqual([]);
});

test('a file written outside the app keeps its bytes and modification time through projection', async () => {
  await writeFile(join(folder, 'seed.md'), 'seed');
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  await runtime.files.reconcile();
  await writeFile(join(folder, 'generated.md'), '# generated\n');
  const before = await stat(join(folder, 'generated.md'));
  await new Promise((settle) => setTimeout(settle, 20));
  await runtime.files.reconcile();
  await runtime.files.reconcile();
  const after = await stat(join(folder, 'generated.md'));
  expect(await readFile(join(folder, 'generated.md'), 'utf8')).toBe('# generated\n');
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.ino).toBe(before.ino);
});

test('settled unchanged files are skipped without hiding a same-size edit that restores the mtime', async () => {
  const path = join(folder, 'note.md');
  await writeFile(path, 'first');
  const past = new Date(Date.now() - 3_600_000);
  await utimes(path, past, past);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  expect((await runtime.files.reconcile()).accepted).toBe(0);
  expect((await runtime.files.reconcile()).accepted).toBe(0);
  expect((await runtime.project.db.query('SELECT reason FROM recovery_version')).rows).toEqual([
    { reason: 'initial-import' },
  ]);
  await writeFile(path, 'fir5t');
  await utimes(path, past, past);
  await runtime.files.reconcile();
  expect((await runtime.project.db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual(
    [{ seq: 1 }, { seq: 2 }],
  );
  expect(await readFile(path, 'utf8')).toBe('fir5t');
});

test('the first pass after an import reads again only the pages the import read inside the settle window', async () => {
  await writeFile(join(folder, 'settled.md'), '# settled\n');
  await writeFile(join(folder, 'touched.md'), '# touched\n');
  const ahead = new Date(Date.now() + 3_600_000);
  await utimes(join(folder, 'touched.md'), ahead, ahead);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const intake = new Set<string>();
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    holdIntake: (relPath) => {
      intake.add(relPath);
      return false;
    },
  });
  expect([...intake]).toEqual(['touched.md']);
  await writeFile(join(folder, 'settled.md'), '# settled, then edited\n');
  await runtime.files.reconcile();
  expect(intake.has('settled.md')).toBe(true);
  expect(await readFile(join(folder, 'settled.md'), 'utf8')).toBe('# settled, then edited\n');
  expect(
    (await runtime.project.db.query<{ count: number }>('SELECT count(*) AS count FROM doc_updates'))
      .rows[0]?.count,
  ).toBe(3);
});

async function runtimeRecordingInvalidations(): Promise<{
  active: LocalBrainRuntime;
  invalidations: unknown[][];
  errors: unknown[];
}> {
  const invalidations: unknown[][] = [];
  const errors: unknown[] = [];
  const active = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async (...args: unknown[]) => {
      invalidations.push(args);
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  runtime = active;
  return { active, invalidations, errors };
}

test('a file deleted on disk reports the exact lifetime it removed', async () => {
  await writeFile(join(folder, 'note.md'), 'original');
  const { active, invalidations, errors } = await runtimeRecordingInvalidations();
  const removed = active.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  expect(removed).toEqual({ id: expect.any(String), epoch: expect.any(String) });
  invalidations.length = 0;

  await rm(join(folder, 'note.md'));
  await active.files.reconcile();

  expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(invalidations).toEqual([
    ['note.md', { status: 'deleted-upstream' }, { docId: removed?.id, epoch: removed?.epoch }],
  ]);
  expect(errors).toEqual([]);
});

test('a file renamed on disk reports the exact lifetime it moved', async () => {
  await writeFile(join(folder, 'note.md'), 'original');
  const { active, invalidations, errors } = await runtimeRecordingInvalidations();
  const moved = active.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  expect(moved).toEqual({ id: expect.any(String), epoch: expect.any(String) });
  invalidations.length = 0;

  await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
  await active.files.reconcile();

  expect(active.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(moved?.id);
  expect(invalidations).toEqual([
    [
      'note.md',
      { status: 'renamed', newPath: 'renamed.md' },
      { docId: moved?.id, epoch: moved?.epoch },
    ],
  ]);
  expect(errors).toEqual([]);
});
