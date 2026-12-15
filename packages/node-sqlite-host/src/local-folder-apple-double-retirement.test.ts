import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openLocalBrainRuntime } from '@inkeep/openknowledge-local-brain';
import { type ContentFilter, createContentFilter } from '@inkeep/openknowledge-server';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { expect, onTestFinished, test } from 'vitest';
import { call, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const APPLE_DOUBLE = Buffer.concat([
  Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]),
  Buffer.from('Mac OS X        '),
]);

function admittingAppleDouble(filter: ContentFilter): ContentFilter {
  return new Proxy(filter, {
    get(target, key) {
      if (key === 'isExcluded')
        return (relativePath: string, options?: Parameters<ContentFilter['isExcluded']>[1]) =>
          basename(relativePath).startsWith('._')
            ? false
            : target.isExcluded(relativePath, options);
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('a ._ sidecar page imported before the built-in rule is retired on the next pass with no trash entry and erased, its file left on disk, and the projection settles', async () => {
  const sandbox = await makeFolderHostSandbox({ 'notes/iota.md': '# Iota\n' });
  onTestFinished(() => sandbox.close());
  const sidecar = join(sandbox.folder, 'notes/._iota.md');
  await writeFile(sidecar, APPLE_DOUBLE);

  const earlier = await openLocalBrainRuntime({
    folder: sandbox.folder,
    projectDir: sandbox.folder,
    stateRoot: join(sandbox.root, 'state'),
    filter: admittingAppleDouble(
      createContentFilter({
        projectDir: sandbox.folder,
        contentDir: sandbox.folder,
        includeAssets: false,
        textOnlyDocuments: true,
      }),
    ),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  const seededBrainId = earlier.project.projectId;
  const sidecarDocId = earlier.storage.docRegistry.idForPath(storedDocumentPath('notes/._iota.md'));
  try {
    expect(sidecarDocId).toBeDefined();
  } finally {
    await earlier.close();
  }

  const host = await sandbox.start();
  expect(host.localBrain.project.projectId).toBe(seededBrainId);
  expect(await host.settleProjection(10_000)).toBe(true);
  const registry = host.localBrain.storage.docRegistry;
  expect(registry.idForPath(storedDocumentPath('notes/iota.md'))).toBeDefined();
  expect(registry.idForPath(storedDocumentPath('notes/._iota.md'))).toBeUndefined();
  expect(new Uint8Array(await readFile(sidecar))).toEqual(new Uint8Array(APPLE_DOUBLE));
  const trash = await call(host, 'GET', 'trash');
  expect(trash).toMatchObject({ status: 200, body: { items: [] } });
  await waitWithinTestBudget(
    'the erase of the retired sidecar page',
    async () => {
      host.localBrain.eraser.wake();
      await host.localBrain.eraser.idle();
      const { rows } = await host.localBrain.project.db.query(
        'SELECT 1 FROM docs WHERE doc_id = ?',
        [sidecarDocId],
      );
      return rows.length === 0;
    },
    { timeoutMs: 30_000 },
  );
});
