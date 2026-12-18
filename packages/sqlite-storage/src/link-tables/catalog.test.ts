import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry } from '../registry/registry.ts';
import { SqlLinkTargetCatalog } from './catalog.ts';

test('wiki links stop reading below missing parents and resume at a real folder after ..', async ({
  onTestFinished,
}) => {
  let selects = 0;
  const db = openNodeSqliteDb(':memory:', {
    interceptor(sql) {
      if (/^\s*SELECT/i.test(sql)) selects++;
    },
  });
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const registry = await createSqliteDocRegistry({ db, brainId });
  const attribution = { actor: 'tester', session: 'catalog', summary: undefined };
  expect(await registry.createFolder({ path: 'Café/Real', attribution })).toEqual({ ok: true });
  expect(
    await registry.createSymlink({ path: 'Café/Alias', target: 'Real', attribution }),
  ).toMatchObject({ ok: true });

  await db.transaction((tx) => {
    const catalog = new SqlLinkTargetCatalog(tx, brainId);
    expect(catalog.followLinks('Cafe\u0301/gone/../ALIAS/Page')).toBe('Cafe\u0301/Real/Page');
    expect(catalog.followLinks('café/alias/Page')).toBeUndefined();
    selects = 0;
    expect(catalog.followLinks(`${'a/'.repeat(31_999)}a`)).toBeUndefined();
    expect(selects).toBeGreaterThan(0);
    expect(selects).toBeLessThanOrEqual(2);
  });
});
