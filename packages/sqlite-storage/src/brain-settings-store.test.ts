import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { expect, onTestFinished, test } from 'vitest';
import { describeSettingsStoreContract } from '../../server/src/public-api/settings-store-contract.test-helper.ts';
import { createBrainSettingsStore } from './brain-settings-store.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { openNodeSqliteDb } from './db/open.ts';

const BRAIN_ID = 'brain-under-test';

async function brainDatabase(stored: StoredValues) {
  const directory = await mkdtemp(join(tmpdir(), 'ok-brain-settings-'));
  const path = join(directory, 'brain.sqlite');
  const db = openNodeSqliteDb(path);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN_ID, 'Brain']);
  for (const [name, value] of Object.entries(stored))
    await db.query('INSERT INTO brain_settings (brain_id, name, value) VALUES (?, ?, ?)', [
      BRAIN_ID,
      name,
      JSON.stringify(value),
    ]);
  return {
    db,
    path,
    remove: async () => {
      if (!db.closed) db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

describeSettingsStoreContract("a brain's settings rows", async (stored) => {
  const { db, remove } = await brainDatabase(stored);
  return { store: createBrainSettingsStore({ db, brainId: BRAIN_ID }), dispose: remove };
});

test("a change is kept in the brain's database, where a store opened later over the same file reads it", async () => {
  const { db, path, remove } = await brainDatabase({ 'later.setting': { kept: true } });
  onTestFinished(remove);
  await createBrainSettingsStore({ db, brainId: BRAIN_ID }).apply(
    ['validation.links', 'content.attachmentFolderPath', 'later.setting'],
    () => ({
      set: { 'validation.links': 'off', 'content.attachmentFolderPath': './' },
      reset: ['later.setting'],
    }),
    ['validation.links', 'content.attachmentFolderPath'],
  );
  db.close();
  const reopened = openNodeSqliteDb(path);
  try {
    expect(
      await createBrainSettingsStore({ db: reopened, brainId: BRAIN_ID }).load([
        'validation.links',
        'content.attachmentFolderPath',
        'later.setting',
      ]),
    ).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'off', 'content.attachmentFolderPath': './' },
    });
  } finally {
    reopened.close();
  }
});
