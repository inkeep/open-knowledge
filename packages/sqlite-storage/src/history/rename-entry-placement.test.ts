import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { DocName } from '@inkeep/openknowledge-server';
import { createBrainDocumentsPublicApi } from '@inkeep/openknowledge-server/brain-public-api';
import { createDocExtensions } from '@inkeep/openknowledge-server/doc-extensions';
import { afterEach, assert, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { SqliteHistoryStore } from './history-store.ts';
import { LOCAL_HISTORY_LINEAGE } from './lineage-policy.ts';
import { encodeSqliteVersionId } from './version-id.ts';

const attribution = { actor: 'tester', session: 'placement-test', summary: undefined };
const T = 1_800_000_000_000;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;
let clock: () => number;
const pages = new Map<string, { readonly doc: Y.Doc; seq: number }>();

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-rename-placement-'));
  clock = () => T;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => clock() });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  for (const page of pages.values()) page.doc.destroy();
  pages.clear();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function create(name: string): Promise<void> {
  const created = await registry.create(name, '.md', attribution);
  if (!created.ok) throw new Error(`create failed: ${created.reason}`);
  pages.set(created.id, { doc: new Y.Doc(), seq: 0 });
}

async function edit(name: string, text: string, actorTimestamp: number): Promise<string> {
  const lookup = registry.lookupForLoad(name as DocName);
  const page = lookup && pages.get(lookup.id);
  if (!lookup || !page) throw new Error(`no page named ${name}`);
  const before = Y.encodeStateVector(page.doc);
  const source = page.doc.getText('source');
  source.insert(source.length, text);
  const bytes = Buffer.from(Y.encodeStateAsUpdate(page.doc, before));
  page.seq += 1;
  const seq = page.seq;
  await db.transaction((tx) =>
    insertUpdateFixture(tx, {
      docId: lookup.id,
      epoch: lookup.epoch,
      seq,
      bytes,
      principal: 'writer',
      session: 'editor',
      brainId,
      actorTimestamp,
      summary: null,
    }),
  );
  return encodeSqliteVersionId(lookup.epoch, seq);
}

async function rename(scope: 'doc' | 'subtree', from: string, to: string): Promise<void> {
  expect(await registry.rename({ scope, from, to, attribution })).toMatchObject({ ok: true });
}

const history = () =>
  new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
    lineage: LOCAL_HISTORY_LINEAGE,
  });

async function listed(name: string): Promise<readonly string[]> {
  const listing = await history().listHistory({ doc: name as DocName, limit: 50, offset: 0 });
  return listing.entries.map((entry) => entry.version);
}

async function renameEntry(name: string): Promise<{ version: string; content: unknown }> {
  const version = (await listed(name)).find((entry) => entry.startsWith('r.'));
  if (version === undefined) throw new Error(`no rename entry for ${name}`);
  const read = await history().readVersionContent({ doc: name as DocName, version });
  return { version, content: read.ok ? read.content : read };
}

function documentsClient() {
  const handler = createBrainDocumentsPublicApi({
    projectId: brainId,
    docExtensions: createDocExtensions(),
    history: history(),
    documents: {
      exists: (name) => registry.lookupForLoad(name) !== undefined,
      readDoc: async () => ({ ok: false, reason: 'not-found' }),
    },
    registry,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: brainId, actor: { kind: 'principal', id: attribution.actor } },
    }),
  });
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, init)),
  }).brains.documents;
}

test('an edit captured in the same millisecond right after a rename sits after its rename entry', async () => {
  await create('draft');
  const first = await edit('draft', 'one ', T - 5);
  await rename('doc', 'draft', 'essay');
  const second = await edit('essay', 'two ', T);

  const renamed = await renameEntry('essay');
  expect(renamed.content).toBe('one ');
  expect(await listed('essay')).toEqual([second, renamed.version, first]);
});

test('a rename version with an imported event ID reads back through REST exactly as listed', async () => {
  await create('draft');
  await edit('draft', 'before rename', T - 5);
  await rename('doc', 'draft', 'essay');
  const eventId = 'Imported Rename Event.1';
  await db.query("UPDATE catalog_events SET event_id = ? WHERE op = 'rename'", [eventId]);

  const versions = documentsClient().versions;
  const documentId = registry.idForName('essay' as DocName);
  assert.isDefined(documentId);
  const ref = { brainId, documentId };
  const listing = await versions.list(ref);
  const renamed = listing.items.find((entry) => entry.rename !== null);
  assert.isDefined(renamed);
  expect(await versions.get({ ...ref, version: renamed.version })).toMatchObject({
    version: renamed.version,
    rename: { from: 'draft', to: 'essay' },
    content: 'before rename',
  });
});

test('after a burst of renames and a clock that steps backwards, later edits still sit after the rename entry', async () => {
  for (const name of ['x', 'y', 'z']) await create(name);
  await create('draft');
  const first = await edit('draft', 'one ', T - 120_000);
  for (const name of ['x', 'y', 'z']) await rename('doc', name, `${name}-moved`);
  clock = () => T - 60_000;
  await rename('doc', 'draft', 'essay');
  const second = await edit('essay', 'two ', clock());

  const renamed = await renameEntry('essay');
  expect(renamed.content).toBe('one ');
  expect(await listed('essay')).toEqual([second, renamed.version, first]);
});

test("a folder rename places each moved page's entry at that page's own log position", async () => {
  await create('drafts/long');
  await create('drafts/short');
  await edit('drafts/long', 'long one ', T - 10);
  await edit('drafts/long', 'long two ', T - 5);
  const shortFirst = await edit('drafts/short', 'short one ', T - 5);
  await rename('subtree', 'drafts', 'published');
  const longAfter = await edit('published/long', 'long three ', T);
  const shortAfter = await edit('published/short', 'short two ', T);

  const long = await renameEntry('published/long');
  expect(long.content).toBe('long one long two ');
  expect((await listed('published/long')).slice(0, 2)).toEqual([longAfter, long.version]);
  const short = await renameEntry('published/short');
  expect(short.content).toBe('short one ');
  expect(await listed('published/short')).toEqual([shortAfter, short.version, shortFirst]);
});

test('a rename recorded before log positions were stored is placed by its time and reads the content at that time', async () => {
  await create('draft');
  const first = await edit('draft', 'one ', T - 10);
  await rename('doc', 'draft', 'essay');
  const second = await edit('essay', 'two ', T + 10);
  await db.query("UPDATE catalog_events SET doc_log_seq = NULL WHERE op = 'rename'");

  const renamed = await renameEntry('essay');
  expect(renamed.content).toBe('one ');
  expect(await listed('essay')).toEqual([second, renamed.version, first]);
});

test('pages tied renames in their history order before the first edit', async () => {
  await create('draft');
  await rename('doc', 'draft', 'essay');
  await db.query("UPDATE catalog_events SET rowid = 9007199254740992 WHERE op = 'rename'");
  await rename('doc', 'essay', 'finished');
  await db.query("UPDATE catalog_events SET actor_timestamp = ? WHERE op = 'rename'", [T]);
  const versions = documentsClient().versions;
  const documentId = registry.idForName('finished' as DocName);
  assert.isDefined(documentId);
  const query = { brainId, documentId, limit: 1 };
  const first = await versions.list(query);
  expect(first.items).toMatchObject([{ rename: { from: 'essay', to: 'finished' } }]);
  assert.isNotNull(first.nextCursor);
  expect(first.nextCursor.length).toBeLessThanOrEqual(200);
  const second = await versions.list({ ...query, cursor: first.nextCursor });
  expect(second.items).toMatchObject([{ rename: { from: 'draft', to: 'essay' } }]);
  expect(second.nextCursor).toBeNull();
});
