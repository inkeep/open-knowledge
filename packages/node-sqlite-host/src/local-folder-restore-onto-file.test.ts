import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

test('a page restored onto a path that holds a file the catalog does not know never overwrites that file, and the page takes that file’s text as its latest version', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'kept/page.md': '# Page from the brain\n' },
    'ok-restore-onto-file-',
  );
  sandboxes.push(sandbox);
  const withheld = new Set<string>();
  const host = await sandbox.start({ holdIntake: (relPath) => withheld.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const v1 = (route: string) => `${host.url}/v1/brains/local/${route}`;
  const deleted = await fileActions(host).delete({ kind: 'file', path: 'kept/page.md' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const trashEntryId: string = deleted.body.trashEntry.id;
  expect(await host.settleProjection(5000)).toBe(true);
  withheld.add('kept/page.md');
  await writeFile(join(sandbox.folder, 'kept/page.md'), '# Written by another app\n');

  const restored = await fetch(v1(`trash/${encodeURIComponent(trashEntryId)}/restore`), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: '{}',
  });
  expect(restored.status).toBe(200);
  await host.settleProjection(5000);
  withheld.delete('kept/page.md');
  await host.localBrain.files.reconcile();
  await host.settleProjection(5000);

  expect(await readFile(join(sandbox.folder, 'kept/page.md'), 'utf8')).toBe(
    '# Written by another app\n',
  );
  const stored = await fetch(v1('documents/content?path=kept%2Fpage.md'), {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(((await stored.json()) as { content: string }).content).toBe('# Written by another app\n');
  const pending = await host.localBrain.project.db.query<{ deleted: number }>(
    'SELECT deleted FROM local_projection_obligations WHERE settled_at IS NULL AND superseded_by IS NULL',
  );
  expect(pending.rows).toEqual([]);
});
