import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';
import { exerciseSkillImportsAfterMigration } from './skill-imports-scenario.test-helper.ts';

test('a new brain records, renames and reads skill imports', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  const after = await exerciseSkillImportsAfterMigration(db);
  expect(after.recorded).toEqual({
    pdf: expect.objectContaining({ source: 'acme/studio', importedBy: 'person-a' }),
    sign: expect.objectContaining({ contentHash: 'upstream-b' }),
  });
  expect(after.renamed).toEqual({
    forms: expect.objectContaining({ contentHash: 'upstream-a', baselineRef: 'baseline-a' }),
    sign: expect.objectContaining({ contentHash: 'upstream-b' }),
  });
  expect(after.rows).toEqual([
    { brain_id: 'p', skill_name: 'forms' },
    { brain_id: 'p', skill_name: 'sign' },
  ]);
  expect(after.unknownBrainRefusal).toMatch(/FOREIGN KEY constraint failed/);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
