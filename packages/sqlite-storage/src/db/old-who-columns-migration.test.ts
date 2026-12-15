import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { appendLogUpdate } from '../doclog/append.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import {
  columnsOf,
  DROPPED_COLUMNS,
  docUpdateSchemaObjects,
} from './old-who-columns-scenario.test-helper.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';
import { PAYLOAD_CHUNK_BYTES } from './storage-limits.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openStore(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-old-who-columns-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  handles.push(db);
  return db;
}

async function ledgerCount(db: NodeBrainDb): Promise<number> {
  return Number(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations')).rows[0]?.n,
  );
}

async function expectColumnsDropped(db: NodeBrainDb): Promise<void> {
  for (const [table, dropped] of Object.entries(DROPPED_COLUMNS))
    for (const column of dropped) expect(await columnsOf(db, table), table).not.toContain(column);
  expect(await columnsOf(db, 'doc_updates')).toContain('session');
  expect(await columnsOf(db, 'catalog_events')).toContain('session');
  expect(await columnsOf(db, 'asset_versions')).toContain('session');
  expect(await columnsOf(db, 'doc_log_state')).toContain('truncated_session');
  expect(await columnsOf(db, 'recent_writes')).toEqual(
    expect.arrayContaining(['principal', 'session']),
  );
}

test('a new local brain records page writes without the old columns and removes their chunks on deletion', async () => {
  const db = openStore();

  await applyLocalBrainMigrations(db);

  await expectColumnsDropped(db);
  expect(await ledgerCount(db)).toBe(migrations.length);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain')");
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('d', 'b', 'd.md', 'e')",
  );
  const ydoc = new Y.Doc();
  ydoc.getText('source').insert(0, 'x'.repeat(PAYLOAD_CHUNK_BYTES + 1));
  await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId: parseDocId('d'),
      epoch: 'e',
      bytes: Y.encodeStateAsUpdate(ydoc),
      principal: 'person-ada',
      session: 'session-fresh',
      writer: {
        principalId: 'person-ada',
        clientId: null,
        connectionType: 'browser',
        sessionId: null,
        sessionName: null,
      },
      brainId: 'b',
      actorTimestamp: 1,
    }),
  );
  expect(
    (await db.query('SELECT session, principal_id, actor_connection_type FROM doc_updates')).rows,
  ).toEqual([
    { session: 'session-fresh', principal_id: 'person-ada', actor_connection_type: 'browser' },
  ]);
  expect(
    (await db.query("SELECT principal FROM recent_writes WHERE session = 'session-fresh'")).rows,
  ).toEqual([{ principal: 'person-ada' }]);
  const chunks = "SELECT chunk_index FROM doc_update_chunks WHERE doc_id = 'd'";
  expect((await db.query(chunks)).rows).toEqual([{ chunk_index: 1 }]);
  await db.query("DELETE FROM doc_updates WHERE doc_id = 'd'");
  expect((await db.query(chunks)).rows).toEqual([]);
});

test('a new Cloud brain starts with the same tables as a new local brain', async () => {
  const cloud = openStore();
  const local = openStore();

  await applyMigrationBundle(cloud, migrations);
  await applyLocalBrainMigrations(local);

  await expectColumnsDropped(cloud);
  for (const table of Object.keys(DROPPED_COLUMNS))
    expect(await columnsOf(cloud, table)).toEqual(await columnsOf(local, table));
  expect(await docUpdateSchemaObjects(cloud)).toEqual(await docUpdateSchemaObjects(local));
});
