import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { daemonFsAdapter, type PublicationFsAdapter } from '@inkeep/openknowledge-daemon';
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
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test } from 'vitest';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { LocalBrainImport } from './import.ts';
import { LocalProjector } from './projector.ts';

const SAVED = 'Saved page.\n';
const OTHER_FOLDERS_PAGE = 'A page of the folder now at the served path.\n';

test.runIf(probeCaseInsensitiveTmp())(
  'a page renamed only in letter case on a drive that keeps the old spelling, while another folder takes the served path, is refused before anything in that folder is renamed or written on a case-insensitive disk',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-projector-respell-replaced-')));
    const resources: {
      db?: NodeProjectDb;
      importer?: LocalBrainImport;
      storage?: ProjectStorageBundle;
      lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
    } = {};
    onTestFinished(async () => {
      try {
        await resources.storage?.collaborationPersistence.drain?.(5000);
      } finally {
        try {
          await resources.lease?.release();
        } finally {
          resources.importer?.close();
          resources.db?.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    });
    const folder = join(root, 'content');
    const state = join(root, 'state');
    await mkdir(folder);
    await mkdir(state);
    await writeFile(join(folder, 'note.md'), SAVED, { flag: 'wx', flush: true });
    const db = openNodeSqliteDb(join(root, 'project.sqlite'));
    resources.db = db;
    await applyLocalProjectMigrations(db);
    const brainId = randomUUID();
    const bindingId = randomUUID();
    const importer = await LocalBrainImport.open({
      db,
      folder,
      stateDir: state,
      projectId: brainId,
      bindingId,
      generation: randomUUID(),
      filter: { isExcluded: () => false, isDirExcluded: () => false },
      versionCeiling: 2,
      locatorFormatVersion: 1,
    });
    resources.importer = importer;
    await importer.stage();
    await importer.activate(async () => {});
    const storage = await createProjectStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: randomUUID(),
    });
    resources.storage = storage;
    resources.lease = await storage.lease.acquire();
    expect(
      await storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('Note.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    expect((await LocalProjectionJournal.pending(db, bindingId)).at(-1)?.relPath).toBe('Note.md');

    const saved = join(folder, 'note.md');
    const respelled = join(folder, 'Note.md');
    const movedTo = `${folder}-moved`;
    const spellingsKept: string[] = [];
    const fsAdapter: PublicationFsAdapter = {
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === saved && to === respelled) {
          spellingsKept.push(to);
          renameSync(folder, movedTo);
          mkdirSync(folder);
          writeFileSync(join(folder, 'note.md'), OTHER_FOLDERS_PAGE, { flag: 'wx' });
          return;
        }
        await daemonFsAdapter.rename(from, to);
      },
    };
    const projector = new LocalProjector({
      fsAdapter,
      db,
      folder,
      bindingId,
      transactCanonical: storage.transactCanonical,
    });

    await expect(projector.drain()).rejects.toMatchObject({
      name: 'BrainFolderGoneError',
      folder,
      reason: 'replaced',
    });

    expect(spellingsKept).toEqual([respelled]);
    expect(await readdir(folder)).toEqual(['note.md']);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(OTHER_FOLDERS_PAGE);
    expect(await readFile(join(movedTo, 'note.md'), 'utf8')).toBe(SAVED);
  },
);
