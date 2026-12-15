import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { inspectLocalStore } from '../local-store-inspector.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('a new brain starts with an empty description and exposes changes to the inspector', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-brain-description-')));
  dirs.push(dir);
  const path = join(dir, 'project.sqlite');
  const db = openNodeSqliteDb(path);
  handles.push(db);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains(brain_id, name) VALUES(?, ?)', ['brain-a', 'Field notes']);
  expect(
    (await db.query('SELECT name, description FROM brains WHERE brain_id = ?', ['brain-a'])).rows,
  ).toEqual([{ name: 'Field notes', description: '' }]);
  await db.query('UPDATE brains SET description = ? WHERE brain_id = ?', [
    'Bird counts from the north ridge',
    'brain-a',
  ]);
  expect(inspectLocalStore(path)).toMatchObject({
    ok: true,
    schema: 'current',
    brains: [
      { brainId: 'brain-a', name: 'Field notes', description: 'Bird counts from the north ridge' },
    ],
  });
});
