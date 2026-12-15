import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

async function holder(name: string): Promise<string | undefined> {
  return (await registry.historyHolder(name))?.name;
}

async function holdInTrash(...ids: readonly (string | undefined)[]): Promise<void> {
  for (const id of ids)
    await db.query(
      'UPDATE docs SET restorable_until = ? WHERE doc_id = ? AND deleted_at IS NOT NULL',
      [clock() + 86_400_000, id],
    );
}

async function renameDoc(from: string, to: string): Promise<void> {
  expect(await registry.rename({ scope: 'doc', from, to, attribution })).toMatchObject({
    ok: true,
  });
}

test('every earlier name of a renamed page leads to the name it holds now', async () => {
  await registry.create('a', '.md', attribution);
  const id = registry.idForName('a');
  await renameDoc('a', 'b');
  await renameDoc('b', 'c');

  expect(await holder('a')).toBe('c');
  expect(await holder('b')).toBe('c');
  expect(registry.idForName('c')).toBe(id);
});

test('a page moved with its folder keeps its earlier path, also after it is renamed again', async () => {
  await registry.create('drafts/plan', '.md', attribution);
  await registry.create('drafts/notes/day-one', '.md', attribution);
  expect(
    await registry.rename({ scope: 'subtree', from: 'drafts', to: 'published', attribution }),
  ).toMatchObject({ ok: true });

  expect(await holder('drafts/plan')).toBe('published/plan');
  expect(await holder('drafts/notes/day-one')).toBe('published/notes/day-one');

  await renameDoc('published/plan', 'plan');
  expect(await holder('drafts/plan')).toBe('plan');
  expect(await holder('published/plan')).toBe('plan');
});

test('a deleted page answers its last name and its earlier names, with its own log, only while the trash holds it', async () => {
  await registry.create('a', '.md', attribution);
  const live = registry.lookupForLoad('a');
  await renameDoc('a', 'b');
  expect(await registry.delete({ scope: 'doc', name: 'b', attribution })).toMatchObject({
    ok: true,
  });
  for (const name of ['a', 'b']) expect(await registry.historyHolder(name)).toBeUndefined();

  await holdInTrash(live?.id);
  for (const name of ['a', 'b'])
    expect(await registry.historyHolder(name)).toEqual({ ...live, name: 'b' });
});

test('pages deleted with their folder answer their paths while the trash holds them, also after the folder was renamed', async () => {
  await registry.create('drafts/plan', '.md', attribution);
  await registry.create('drafts/notes/day-one', '.md', attribution);
  const plan = registry.lookupForLoad('drafts/plan');
  const dayOne = registry.lookupForLoad('drafts/notes/day-one');
  expect(
    await registry.rename({ scope: 'subtree', from: 'drafts', to: 'published', attribution }),
  ).toMatchObject({ ok: true });
  expect(await registry.delete({ scope: 'subtree', name: 'published', attribution })).toMatchObject(
    { ok: true },
  );
  expect(await registry.historyHolder('drafts/plan')).toBeUndefined();
  await holdInTrash(plan?.id, dayOne?.id);

  for (const name of ['drafts/plan', 'published/plan'])
    expect(await registry.historyHolder(name)).toEqual({ ...plan, name: 'published/plan' });
  for (const name of ['drafts/notes/day-one', 'published/notes/day-one'])
    expect(await registry.historyHolder(name)).toEqual({
      ...dayOne,
      name: 'published/notes/day-one',
    });
});

test('a name follows the page that held it last, not an earlier holder', async () => {
  await registry.create('a', '.md', attribution);
  await renameDoc('a', 'first');
  await registry.create('a', '.md', attribution);
  await renameDoc('a', 'second');

  expect(await holder('a')).toBe('second');

  await registry.create('a', '.md', attribution);
  const third = registry.lookupForLoad('a');
  expect(await registry.delete({ scope: 'doc', name: 'a', attribution })).toMatchObject({
    ok: true,
  });
  await holdInTrash(third?.id);
  expect(await registry.historyHolder('a')).toEqual({ ...third, name: 'a' });
});

test('a rename after the clock moved backwards still counts as the latest holder of the name', async () => {
  clock = () => 1_800_000_000_000;
  await registry.create('a', '.md', attribution);
  await renameDoc('a', 'first');
  await registry.create('a', '.md', attribution);
  clock = () => 1_700_000_000_000;
  await renameDoc('a', 'second');

  expect(await holder('a')).toBe('second');
});

test('lineage is read from the catalog, so a reopened registry still resolves earlier names', async () => {
  await registry.create('a', '.md', attribution);
  await renameDoc('a', 'b');
  const reopened = await createSqliteDocRegistry({ db, brainId });

  expect((await reopened.historyHolder('a'))?.name).toBe('b');
  expect(await reopened.historyHolder('never-existed')).toBeUndefined();
});

test('another brain in the same database does not share lineage', async () => {
  await registry.create('a', '.md', attribution);
  await renameDoc('a', 'b');
  const other = await createSqliteDocRegistry({ db, brainId: randomUUID() });

  expect(await other.historyHolder('a')).toBeUndefined();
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
  await cloud.create('plan', '.md', attribution);
  await cloud.create('gone', '.md', attribution);
  const plan = cloud.idForName('plan');
  await cloud.delete({ scope: 'doc', name: 'plan', attribution });
  await cloud.delete({ scope: 'doc', name: 'gone', attribution, permanent: true });

  expect(await cloud.historyHolder('plan')).toMatchObject({ id: plan, name: 'plan' });
  expect(await cloud.historyHolder('gone')).toBeUndefined();

  now += lifetime;
  expect(await cloud.historyHolder('plan')).toBeUndefined();
});
