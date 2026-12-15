import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('an empty suffix projects the document name as written', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query("INSERT INTO folders (folder_id, brain_id, name) VALUES ('img', 'p', 'img')");
  await db.query(
    "INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path) VALUES ('binding', 'p', 'g', 1, 'active', '/fixture')",
  );
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, sort_extension, current_epoch) VALUES ('logo', 'p', 'img', 'logo.png', '', 'e')",
  );
  expect(
    (await db.query("SELECT rel_path FROM local_projection_obligations WHERE doc_id = 'logo'"))
      .rows,
  ).toEqual([{ rel_path: 'img/logo.png' }]);
});
