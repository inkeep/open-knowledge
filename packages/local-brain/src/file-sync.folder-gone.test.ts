import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import type { LocalFileSync } from './file-sync.ts';
import type { BrainFolderGone } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const PAGES = ['a', 'b', 'c', 'kept'];

let base: string;
let folder: string;
let runtime: LocalBrainRuntime | undefined;
let restoreClock: () => void;

beforeEach(async () => {
  forgetNativeSubscriptions();
  restoreClock = installWatcherClock(createManualClock(Date.now()));
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-file-sync-folder-gone-')));
  folder = join(base, 'notes');
  mkdirSync(folder);
  for (const page of PAGES) await writeFile(join(folder, `${page}.md`), `# ${page}\n`);
});

afterEach(async () => {
  try {
    await runtime?.close();
  } finally {
    runtime = undefined;
    restoreClock();
    await rm(base, { recursive: true, force: true });
  }
});

async function livePages(open: LocalBrainRuntime): Promise<string[]> {
  const { rows } = await open.project.db.query<{ name: string }>(
    'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
    [],
  );
  return rows.map(({ name }) => name);
}

async function loadPage(open: LocalBrainRuntime, documentName: DocumentPath): Promise<Y.Doc> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof open.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await open.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName,
  } as unknown as LoadPayload);
  return document;
}

async function storedText(open: LocalBrainRuntime, documentName: DocumentPath): Promise<string> {
  const document = await loadPage(open, documentName);
  try {
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

test.each([
  ['moved away', 'missing'],
  ['replaced by another folder', 'replaced'],
] as const)(
  'a served folder %s right after a pass commits its first removal stops the pass before the next removal commits',
  async (_, reason) => {
    const reported: BrainFolderGone[] = [];
    const removedBeforeTheFolderWent: string[] = [];
    let folderWent = false;
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(base, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
      onFolderGone: (gone) => reported.push(gone),
      onNamespaceChange: (change) => {
        if (change.kind !== 'deleted' || folderWent) return;
        removedBeforeTheFolderWent.push(change.path);
        folderWent = true;
        renameSync(folder, `${folder}-moved`);
        if (reason === 'replaced') mkdirSync(folder);
      },
    });
    expect(await livePages(runtime)).toEqual(PAGES.map((page) => `${page}.md`));
    for (const page of ['a', 'b', 'c']) await rm(join(folder, `${page}.md`));

    await expect(runtime.files.reconcile()).rejects.toMatchObject({
      name: 'BrainFolderGoneError',
      reason,
    });

    expect(removedBeforeTheFolderWent).toHaveLength(1);
    expect({
      live: await livePages(runtime),
      reported,
    }).toEqual({
      live: PAGES.map((page) => `${page}.md`).filter(
        (path) => !removedBeforeTheFolderWent.includes(path),
      ),
      reported: [{ folder, reason }],
    });
  },
);

test.each([
  [
    'taking a page in before an agent write',
    (files: LocalFileSync) =>
      expect(files.takeInBeforeAgentWrite(storedDocumentPath('a.md'), 5000)).resolves.toEqual({
        kind: 'deferred',
      }),
  ],
  [
    'settling a page after an agent write',
    (files: LocalFileSync) =>
      expect(
        files.settleAfterAgentWrite(storedDocumentPath('a.md'), { intake: true, budgetMs: 5000 }),
      ).rejects.toMatchObject({ name: 'BrainFolderGoneError', reason: 'missing' }),
  ],
] as const)(
  'a folder the projector finds gone while %s stops file sync for good at that first sighting',
  async (_, agentWork) => {
    const reported: BrainFolderGone[] = [];
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(base, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
      onFolderGone: (gone) => reported.push(gone),
    });
    const recover = LocalProjector.prototype.recoverOwnedPublications;
    const recoverAfterTheFolderGoes = vi
      .spyOn(LocalProjector.prototype, 'recoverOwnedPublications')
      .mockImplementationOnce(function (this: LocalProjector, ...args) {
        renameSync(folder, `${folder}-moved`);
        return recover.apply(this, args);
      });
    onTestFinished(() => recoverAfterTheFolderGoes.mockRestore());

    await agentWork(runtime.files);
    renameSync(`${folder}-moved`, folder);

    expect(recoverAfterTheFolderGoes).toHaveBeenCalled();
    expect(reported).toEqual([{ folder, reason: 'missing' }]);
    await expect(runtime.files.reconcile()).rejects.toMatchObject({
      name: 'BrainFolderGoneError',
      reason: 'missing',
    });
    expect(reported).toHaveLength(1);
  },
);

test('a page saved after the stop is written into no folder, even once the same folder is back at its path', async () => {
  const reported: BrainFolderGone[] = [];
  const residents = new Map<DocumentPath, Y.Doc>();
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
    resident: async (name) => residents.get(name),
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onFolderGone: (gone) => reported.push(gone),
  });
  renameSync(folder, `${folder}-moved`);
  await expect(runtime.files.reconcile()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'missing',
  });
  renameSync(`${folder}-moved`, folder);
  const saved = '# a\n\nSaved after the folder went.\n';
  const page = await loadPage(runtime, storedDocumentPath('a.md'));
  residents.set(storedDocumentPath('a.md'), page);
  onTestFinished(() => page.destroy());
  Y.applyUpdate(page, stageFileContent(Y.encodeStateAsUpdate(page), saved));

  await expect(
    runtime.files.settleAfterAgentWrite(storedDocumentPath('a.md'), {
      intake: false,
      budgetMs: 5000,
    }),
  ).rejects.toMatchObject({ name: 'BrainFolderGoneError', reason: 'missing' });

  expect({
    stored: await storedText(runtime, storedDocumentPath('a.md')),
    file: readFileSync(join(folder, 'a.md'), 'utf8'),
    reported,
  }).toEqual({ stored: saved, file: '# a\n', reported: [{ folder, reason: 'missing' }] });
});

test('pages whose files a person deleted are all removed while the folder stays', async () => {
  const reported: BrainFolderGone[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
    onFolderGone: (gone) => reported.push(gone),
  });
  for (const page of ['a', 'b', 'c']) await rm(join(folder, `${page}.md`));

  await runtime.files.reconcile();

  expect({ live: await livePages(runtime), reported }).toEqual({ live: ['kept.md'], reported: [] });
});
