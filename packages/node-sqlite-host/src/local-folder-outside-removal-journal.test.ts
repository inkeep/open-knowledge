import { rename } from 'node:fs/promises';
import { join } from 'node:path';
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

const PAGES = ['gone/a', 'gone/b', 'gone/c', 'old/d', 'old/e', 'new/d', 'new/e'];

function livePages(host: LocalFolderHost): string[] {
  return PAGES.filter((name) => host.localBrain.storage.docRegistry.idForName(name) !== undefined);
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
  expect(livePages(rig.host)).toEqual(['gone/a', 'gone/b', 'gone/c', 'old/d', 'old/e']);

  let savesBefore = 0;
  await rig.host.localBrain.files.withFilesSettled(async () => {
    savesBefore = journalSaves.count;
    await rename(join(rig.folder, 'gone'), join(rig.root, 'gone'));
    await rename(join(rig.folder, 'old'), join(rig.folder, 'new'));
  });

  expect(livePages(rig.host)).toEqual(['new/d', 'new/e']);
  expect(journalSaves.count - savesBefore).toBe(1);
  expect(Object.fromEntries(loadRemovedDocsJournal(rig.folder))).toMatchObject({
    'gone/a': { kind: 'deleted' },
    'gone/b': { kind: 'deleted' },
    'gone/c': { kind: 'deleted' },
    'old/d': { kind: 'renamed', newDocName: 'new/d' },
    'old/e': { kind: 'renamed', newDocName: 'new/e' },
  });

  await rig.host.localBrain.files.reconcile();
  expect(journalSaves.count - savesBefore).toBe(1);
});
