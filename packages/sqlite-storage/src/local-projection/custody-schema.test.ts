import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type DrizzleSQLiteSnapshotJSON,
  generateSQLiteDrizzleJson,
  generateSQLiteMigration,
} from 'drizzle-kit/api';
import { expect, test } from 'vitest';
import * as brainSchema from '../db/schema.ts';
import * as sharedCustodySchema from './custody-schema.ts';
import * as daemonCustodySchema from './daemon-custody-schema.ts';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle-custody', import.meta.url));

function latestSnapshot(): DrizzleSQLiteSnapshotJSON {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, 'utf8')) as {
    entries: Array<{ idx: number }>;
  };
  const latest = journal.entries.at(-1);
  if (latest === undefined) throw new Error('the custody migration journal is empty');
  const file = `${MIGRATIONS}/meta/${String(latest.idx).padStart(4, '0')}_snapshot.json`;
  return JSON.parse(readFileSync(file, 'utf8')) as DrizzleSQLiteSnapshotJSON;
}

async function declaredTables(schema: Record<string, unknown>): Promise<string[]> {
  return Object.keys((await generateSQLiteDrizzleJson(schema)).tables).sort();
}

test('the declared custody schema matches the latest migration snapshot, so generating adds nothing', async () => {
  const snapshot = latestSnapshot();
  const declared = await generateSQLiteDrizzleJson(daemonCustodySchema, snapshot.id);

  expect(await generateSQLiteMigration(snapshot, declared)).toEqual([]);
});

test('custody.db declares every table it shares with the brain database', async () => {
  expect(await declaredTables(daemonCustodySchema)).toEqual(
    expect.arrayContaining(await declaredTables(sharedCustodySchema)),
  );
});

test('the brain schema leaves recovery episodes and original receipts in custody.db', async () => {
  const brainTables = await declaredTables(brainSchema);

  expect(brainTables).toContain('recovery_version');
  expect(brainTables).not.toContain('recovery_episode');
  expect(brainTables).not.toContain('recovery_operation');
});
