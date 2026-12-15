import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'lineage-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;
let clock: () => number;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-rename-lineage-'));
  clock = Date.now;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => clock() });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function holder(name: DocumentPath): Promise<string | undefined> {
  return (await registry.historyHolder(name))?.name;
}

async function holdInTrash(...ids: readonly (string | undefined)[]): Promise<void> {
  for (const id of ids)
    await db.query(
      'UPDATE docs SET restorable_until = ? WHERE doc_id = ? AND deleted_at IS NOT NULL',
      [clock() + 86_400_000, id],
    );
}

async function renameDoc(from: DocumentPath, to: DocumentPath): Promise<void> {
  expect(await registry.rename({ scope: 'doc', from, to, attribution })).toMatchObject({
    ok: true,
  });
}

test('every earlier name of a renamed page leads to the name it holds now', async () => {
  await registry.create(storedDocumentPath('a.md'), attribution);
  const id = registry.idForPath(storedDocumentPath('a.md'));
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
  await renameDoc(storedDocumentPath('b.md'), storedDocumentPath('c.md'));

  expect(await holder(storedDocumentPath('a.md'))).toBe('c.md');
  expect(await holder(storedDocumentPath('b.md'))).toBe('c.md');
  expect(registry.idForPath(storedDocumentPath('c.md'))).toBe(id);
});

test('a page moved with its folder keeps its earlier path, also after it is renamed again', async () => {
  await registry.create(storedDocumentPath('drafts/plan.md'), attribution);
  await registry.create(storedDocumentPath('drafts/notes/day-one.md'), attribution);
  expect(
    await registry.rename({ scope: 'subtree', from: 'drafts', to: 'published', attribution }),
  ).toMatchObject({ ok: true });

  expect(await holder(storedDocumentPath('drafts/plan.md'))).toBe('published/plan.md');
  expect(await holder(storedDocumentPath('drafts/notes/day-one.md'))).toBe(
    'published/notes/day-one.md',
  );

  await renameDoc(storedDocumentPath('published/plan.md'), storedDocumentPath('plan.md'));
  expect(await holder(storedDocumentPath('drafts/plan.md'))).toBe('plan.md');
  expect(await holder(storedDocumentPath('published/plan.md'))).toBe('plan.md');
});

test('a deleted page answers its last name and its earlier names, with its own log, only while the trash holds it', async () => {
  await registry.create(storedDocumentPath('a.md'), attribution);
  const live = registry.lookupForLoad(storedDocumentPath('a.md'));
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
  expect(
    await registry.delete({ scope: 'doc', path: storedDocumentPath('b.md'), attribution }),
  ).toMatchObject({
    ok: true,
  });
  for (const name of ['a.md', 'b.md'].map(storedDocumentPath))
    expect(await registry.historyHolder(name)).toBeUndefined();

  await holdInTrash(live?.id);
  for (const name of ['a.md', 'b.md'].map(storedDocumentPath))
    expect(await registry.historyHolder(name)).toEqual({ ...live, name: 'b.md' });
});

test('pages deleted with their folder answer their paths while the trash holds them, also after the folder was renamed', async () => {
  await registry.create(storedDocumentPath('drafts/plan.md'), attribution);
  await registry.create(storedDocumentPath('drafts/notes/day-one.md'), attribution);
  const plan = registry.lookupForLoad(storedDocumentPath('drafts/plan.md'));
  const dayOne = registry.lookupForLoad(storedDocumentPath('drafts/notes/day-one.md'));
  expect(
    await registry.rename({ scope: 'subtree', from: 'drafts', to: 'published', attribution }),
  ).toMatchObject({ ok: true });
  expect(await registry.delete({ scope: 'subtree', path: 'published', attribution })).toMatchObject(
    { ok: true },
  );
  expect(await registry.historyHolder(storedDocumentPath('drafts/plan.md'))).toBeUndefined();
  await holdInTrash(plan?.id, dayOne?.id);

  for (const name of ['drafts/plan.md', 'published/plan.md'].map(storedDocumentPath))
    expect(await registry.historyHolder(name)).toEqual({ ...plan, name: 'published/plan.md' });
  for (const name of ['drafts/notes/day-one.md', 'published/notes/day-one.md'].map(
    storedDocumentPath,
  ))
    expect(await registry.historyHolder(name)).toEqual({
      ...dayOne,
      name: 'published/notes/day-one.md',
    });
});

test('a name follows the page that held it last, not an earlier holder', async () => {
  await registry.create(storedDocumentPath('a.md'), attribution);
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('first.md'));
  await registry.create(storedDocumentPath('a.md'), attribution);
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('second.md'));

  expect(await holder(storedDocumentPath('a.md'))).toBe('second.md');

  await registry.create(storedDocumentPath('a.md'), attribution);
  const third = registry.lookupForLoad(storedDocumentPath('a.md'));
  expect(
    await registry.delete({ scope: 'doc', path: storedDocumentPath('a.md'), attribution }),
  ).toMatchObject({
    ok: true,
  });
  await holdInTrash(third?.id);
  expect(await registry.historyHolder(storedDocumentPath('a.md'))).toEqual({
    ...third,
    name: 'a.md',
  });
});

test('a rename after the clock moved backwards still counts as the latest holder of the name', async () => {
  clock = () => 1_800_000_000_000;
  await registry.create(storedDocumentPath('a.md'), attribution);
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('first.md'));
  await registry.create(storedDocumentPath('a.md'), attribution);
  clock = () => 1_700_000_000_000;
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('second.md'));

  expect(await holder(storedDocumentPath('a.md'))).toBe('second.md');
});

test('lineage is read from the catalog, so a reopened registry still resolves earlier names', async () => {
  await registry.create(storedDocumentPath('a.md'), attribution);
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
  const reopened = await createSqliteDocRegistry({ db, brainId });

  expect((await reopened.historyHolder(storedDocumentPath('a.md')))?.name).toBe('b.md');
  expect(await reopened.historyHolder(storedDocumentPath('never-existed.md'))).toBeUndefined();
});

test('another brain in the same database does not share lineage', async () => {
  await registry.create(storedDocumentPath('a.md'), attribution);
  await renameDoc(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
  const other = await createSqliteDocRegistry({ db, brainId: randomUUID() });

  expect(await other.historyHolder(storedDocumentPath('a.md'))).toBeUndefined();
});

test('a page in the Cloud trash answers its name until its restorable time passes', async () => {
  const lifetime = 86_400_000;
  let now = 1_800_000_000_000;
  clock = () => now;
  const cloud = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: lifetime,
  });
  await cloud.create(storedDocumentPath('plan.md'), attribution);
  await cloud.create(storedDocumentPath('gone.md'), attribution);
  const plan = cloud.idForPath(storedDocumentPath('plan.md'));
  await cloud.delete({ scope: 'doc', path: storedDocumentPath('plan.md'), attribution });
  await cloud.delete({
    scope: 'doc',
    path: storedDocumentPath('gone.md'),
    attribution,
    permanent: true,
  });

  expect(await cloud.historyHolder(storedDocumentPath('plan.md'))).toMatchObject({
    id: plan,
    name: 'plan.md',
  });
  expect(await cloud.historyHolder(storedDocumentPath('gone.md'))).toBeUndefined();

  now += lifetime;
  expect(await cloud.historyHolder(storedDocumentPath('plan.md'))).toBeUndefined();
});
