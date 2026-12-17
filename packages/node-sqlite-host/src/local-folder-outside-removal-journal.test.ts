import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { loadRemovedDocsJournal } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const journalSaves = vi.hoisted(() => ({ count: 0 }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    saveRemovedDocsJournal: (...args: Parameters<typeof server.saveRemovedDocsJournal>) => {
      journalSaves.count++;
      server.saveRemovedDocsJournal(...args);
    },
  };
});

const PAGES = [
  'gone/a.md',
  'gone/b.md',
  'gone/c.md',
  'old/d.md',
  'old/e.md',
  'new/d.md',
  'new/e.md',
];

function livePages(host: LocalFolderHost): string[] {
  return PAGES.filter(
    (path) => host.localBrain.storage.docRegistry.idForPath(storedDocumentPath(path)) !== undefined,
  );
}

test('a file sync pass that takes in several removals from disk saves the removal journal once', async () => {
  const rig = await bootFolderHostRig({
    'welcome.md': '# Welcome\n',
    'gone/a.md': '# A\n',
    'gone/b.md': '# B\n',
    'gone/c.md': '# C\n',
    'old/d.md': '# D\n',
    'old/e.md': '# E\n',
  });
  onTestFinished(() => rig.close());
  await rig.host.opening;
  expect(await rig.host.settleProjection(10_000)).toBe(true);
  expect(livePages(rig.host)).toEqual([
    'gone/a.md',
    'gone/b.md',
    'gone/c.md',
    'old/d.md',
    'old/e.md',
  ]);

  let savesBefore = 0;
  await rig.host.localBrain.files.withFilesSettled(async () => {
    savesBefore = journalSaves.count;
    await rename(join(rig.folder, 'gone'), join(rig.root, 'gone'));
    await rename(join(rig.folder, 'old'), join(rig.folder, 'new'));
  });

  expect(livePages(rig.host)).toEqual(['new/d.md', 'new/e.md']);
  expect(journalSaves.count - savesBefore).toBe(1);
  expect(Object.fromEntries(loadRemovedDocsJournal(rig.folder))).toMatchObject({
    'gone/a.md': { kind: 'deleted' },
    'gone/b.md': { kind: 'deleted' },
    'gone/c.md': { kind: 'deleted' },
    'old/d.md': { kind: 'renamed', newDocumentPath: 'new/d.md' },
    'old/e.md': { kind: 'renamed', newDocumentPath: 'new/e.md' },
  });

  await rig.host.localBrain.files.reconcile();
  expect(journalSaves.count - savesBefore).toBe(1);
});
