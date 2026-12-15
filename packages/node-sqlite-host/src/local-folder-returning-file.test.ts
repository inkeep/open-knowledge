import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentContent,
  documentHistory,
  type FolderHostSandbox,
  fileActions,
  newestVersion,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

function pageId(host: LocalFolderHost, name: DocumentPath): string | undefined {
  return host.localBrain.storage.docRegistry.idForPath(name);
}

async function trashEntries(host: LocalFolderHost) {
  const listed = await call(host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  return listed.body.items as { id: string; path: string }[];
}

test('a file that reappears at a deleted page path is a new page, and the old page restores beside it as -1', async () => {
  const rig = await bootFolderHostRig({ 'plan.md': '# Plan\n\nOld words.\n' });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  const imported = await newestVersion(host, 'plan.md');
  await writeAsAgent(host, 'plan', '# Plan\n\nOld words, edited.\n');
  const oldId = pageId(host, storedDocumentPath('plan.md'));
  expect(oldId).toEqual(expect.any(String));
  const oldHistory = await documentHistory(host, 'plan.md');
  expect(oldHistory.versions[0]?.version).not.toBe(imported);

  const deleted = await fileActions(host).delete({ kind: 'file', path: 'plan.md' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const entryId: string = deleted.body.trashEntry.id;

  await writeFile(join(rig.folder, 'plan.md'), '# Plan\n\nNew words.\n');
  await host.localBrain.files.reconcile();

  const newId = pageId(host, storedDocumentPath('plan.md'));
  expect(newId).toEqual(expect.any(String));
  expect(newId).not.toBe(oldId);
  expect(await documentContent(host, 'plan')).toBe('# Plan\n\nNew words.\n');
  expect((await trashEntries(host)).map(({ id, path }) => ({ id, path }))).toEqual([
    { id: entryId, path: 'plan.md' },
  ]);

  const restored = await call(host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await host.localBrain.files.reconcile();

  expect(await readFile(join(rig.folder, 'plan.md'), 'utf8')).toBe('# Plan\n\nNew words.\n');
  expect(await readFile(join(rig.folder, 'plan-1.md'), 'utf8')).toBe(
    '# Plan\n\nOld words, edited.\n',
  );
  expect(pageId(host, storedDocumentPath('plan-1.md'))).toBe(oldId);
  expect(pageId(host, storedDocumentPath('plan.md'))).toBe(newId);
  expect(await documentHistory(host, 'plan-1.md')).toEqual(oldHistory);
  expect(await trashEntries(host)).toEqual([]);
}, 60_000);
