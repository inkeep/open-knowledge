import { expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../../db/migrate.ts';
import { openNodeSqliteDb } from '../../db/open.ts';
import { createSqliteDocRegistry } from '../registry.ts';

test('catalog observers receive full asset and link paths 1030 folders deep, including folder moves', async ({
  onTestFinished,
}) => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const files: string[] = [];
  const links: string[] = [];
  const registry = await createSqliteDocRegistry({
    db,
    brainId: 'brain',
    observer: {
      filesCataloged: (_conn, paths) => {
        for (const path of paths) files.push(path);
      },
      linksCataloged: (_conn, paths) => {
        for (const path of paths) links.push(path);
      },
    },
  });
  const attribution = { actor: 'tester', session: 'catalog', summary: undefined };
  const parent = 'f/'.repeat(1029);
  const folder = `${parent}old`;
  const to = `${parent}new`;
  expect(await registry.createFolder({ path: folder, attribution })).toMatchObject({ ok: true });
  expect(
    await registry.createAsset({
      folder,
      filename: 'map.png',
      ext: '.png',
      sha256: 'ab'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(10),
    }),
  ).toMatchObject({ ok: true });
  expect(await registry.rename({ scope: 'subtree', from: folder, to, attribution })).toMatchObject({
    ok: true,
  });
  expect(
    await registry.createSymlink({ path: `${to}/alias`, target: 'map.png', attribution }),
  ).toMatchObject({ ok: true });

  expect.soft(files).toEqual([`${folder}/map.png`, `${folder}/map.png`, `${to}/map.png`]);
  expect(links).toEqual([`${to}/alias`]);
});
