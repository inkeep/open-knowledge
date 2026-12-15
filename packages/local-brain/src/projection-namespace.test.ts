import { randomUUID } from 'node:crypto';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  type NameClash,
  PENDING_PROJECTION_DOCS_SQL,
  ProjectionNamespace,
  pendingProjectionDocs,
  wholeNamespaceClashes,
} from './projection-namespace.ts';

type Db = ReturnType<typeof openNodeSqliteDb>;

const binding = 'binding';
const generation = 'generation';
let db: Db;
let brain: string;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalProjectMigrations(db);
  brain = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, generation, '/unused'],
    );
  });
});

afterEach(() => {
  db.close();
});

async function folder(name: string, parent: string | null = null): Promise<string> {
  const folderId = randomUUID();
  await db.query(
    'INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
    [folderId, brain, parent, name],
  );
  return folderId;
}

async function doc(
  name: string,
  options: { readonly parent?: string; readonly extension?: '' | '.mdx' } = {},
): Promise<string> {
  const docId = randomUUID();
  await db.query(
    `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch)
    VALUES (?, ?, ?, ?, ?)`,
    [docId, brain, options.parent ?? null, `${name}${options.extension ?? '.md'}`, randomUUID()],
  );
  return docId;
}

async function map(docId: string): Promise<void> {
  await db.query(
    `INSERT OR REPLACE INTO doc_mapping (workspace_id, doc_id, rel_path, seq)
    SELECT binding_id || ':' || generation || ':' || binding_epoch, doc_id, rel_path, 0
    FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ?
    ORDER BY operation_id DESC LIMIT 1`,
    [binding, docId],
  );
}

async function answers(
  namespace: ProjectionNamespace,
  docIds: readonly string[],
): Promise<{ fast: Map<string, NameClash | undefined>; whole: Map<string, NameClash> }> {
  return db.transaction((tx) => ({
    fast: namespace.clashes(tx, docIds),
    whole: wholeNamespaceClashes(tx, binding),
  }));
}

function expectSameAnswers(
  docIds: readonly string[],
  fast: Map<string, NameClash | undefined>,
  whole: Map<string, NameClash>,
): void {
  expect(Object.fromEntries(docIds.map((docId) => [docId, fast.get(docId) ?? null]))).toEqual(
    Object.fromEntries(docIds.map((docId) => [docId, whole.get(docId) ?? null])),
  );
}

test('a changed page is held naming an unchanged page it folds onto', async () => {
  const stored = await doc('NOTE');
  await map(stored);
  for (let i = 0; i < 50; i++) await doc(`idle-${i}`);
  const namespace = new ProjectionNamespace(binding);
  await answers(namespace, [stored]);
  const changed = await doc('note');

  const { fast, whole } = await answers(namespace, [changed]);

  expect(fast.get(changed)).toEqual({ relPath: 'note.md', clashesWith: 'NOTE.md' });
  expectSameAnswers([changed], fast, whole);
});

test('a page under a folder is held naming a text page with the folder name, and the reverse', async () => {
  const text = await doc('Notes', { extension: '' });
  await map(text);
  const notes = await folder('notes');
  const inside = await doc('inside', { parent: notes });
  const namespace = new ProjectionNamespace(binding);

  const first = await answers(namespace, [text, inside]);
  expect(first.fast.get(text)).toBeUndefined();
  expect(first.fast.get(inside)).toEqual({ relPath: 'notes/inside.md', clashesWith: 'Notes' });
  expectSameAnswers([text, inside], first.fast, first.whole);

  await db.query('DELETE FROM doc_mapping WHERE doc_id = ?', [text]);
  await map(inside);
  const second = await answers(namespace, [text, inside]);
  expect(second.fast.get(text)).toEqual({ relPath: 'Notes', clashesWith: 'notes' });
  expect(second.fast.get(inside)).toBeUndefined();
  expectSameAnswers([text, inside], second.fast, second.whole);
});

test('renaming the page a held page folds onto clears the hold on the next answer', async () => {
  const stored = await doc('STRASSE');
  await map(stored);
  const held = await doc('straße');
  const namespace = new ProjectionNamespace(binding);
  expect((await answers(namespace, [held])).fast.get(held)).toEqual({
    relPath: 'straße.md',
    clashesWith: 'STRASSE.md',
  });

  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['road.md', stored]);
  const { fast, whole } = await answers(namespace, [held, stored]);

  expect(fast.get(held)).toBeUndefined();
  expectSameAnswers([held, stored], fast, whole);
});

test('the pending-page read searches only unsettled, unsuperseded obligations, not the settled history', async () => {
  const plan = (
    await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${PENDING_PROJECTION_DOCS_SQL}`, [
      binding,
    ])
  ).rows.map((row) => row.detail);

  expect(plan).toEqual([
    'SEARCH local_projection_obligations USING INDEX local_projection_unsettled (binding_id=?)',
  ]);
});

test('each page with a pending obligation is read once, however many revisions it has pending', async () => {
  const first = await doc('first');
  const second = await doc('second');
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', first]);
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['again.md', first]);

  const pending = await db.transaction((tx) => pendingProjectionDocs(tx, binding));

  expect(pending.toSorted()).toEqual([first, second].toSorted());
});

const NAMES = [
  'note',
  'NOTE',
  'Note',
  'straße',
  'STRASSE',
  'Strasse',
  'Café',
  'Café',
  'x',
  'X',
  '😀',
  '～',
  'b',
];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test.each(Array.from({ length: 40 }, (_, index) => index + 1))(
  'case and script variants renamed, moved, deleted and mapped at random give the whole namespace answer (seed %i)',
  async (seed) => {
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const folders: { id: string; parent: string | null; name: string }[] = [];
    const docs: {
      id: string;
      parent: string | null;
      name: string;
      suffix: '.md' | '.mdx' | '';
      live: boolean;
    }[] = [];
    const taken = (parent: string | null, name: string) =>
      folders.some((f) => f.parent === parent && f.name === name) ||
      docs.some((d) => d.live && d.parent === parent && d.name === name);
    const incremental = new ProjectionNamespace(binding);
    let clashesSeen = 0;
    for (let step = 0; step < 80; step++) {
      const action = next();
      const parent = folders.length > 0 && next() < 0.6 ? pick(folders).id : null;
      const name = pick(NAMES);
      const live = docs.filter((d) => d.live);
      if (action < 0.3 && !taken(parent, name)) {
        const extension = pick([undefined, '.mdx', ''] as const);
        const id = await doc(name, {
          ...(parent === null ? {} : { parent }),
          ...(extension === undefined ? {} : { extension }),
        });
        docs.push({ id, parent, name, suffix: extension ?? '.md', live: true });
      } else if (action < 0.45 && !taken(parent, name)) {
        folders.push({ id: await folder(name, parent), parent, name });
      } else if (action < 0.6 && live.length > 0) {
        const target = pick(live);
        if (!taken(parent, name)) {
          await db.query('UPDATE docs SET name = ?, parent_folder_id = ? WHERE doc_id = ?', [
            `${name}${target.suffix}`,
            parent,
            target.id,
          ]);
          target.name = name;
          target.parent = parent;
        }
      } else if (action < 0.7 && folders.length > 0) {
        const target = pick(folders);
        if (!taken(target.parent, name)) {
          await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', [name, target.id]);
          target.name = name;
        }
      } else if (action < 0.78 && live.length > 0) {
        const target = pick(live);
        await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), target.id]);
        target.live = false;
      } else if (action < 0.92 && live.length > 0) {
        await map(pick(live).id);
      } else if (live.length > 0) {
        await db.query('DELETE FROM doc_mapping WHERE doc_id = ?', [pick(live).id]);
      }
      const docIds = docs.map((d) => d.id);
      const { fast, whole } = await answers(incremental, docIds);
      expectSameAnswers(docIds, fast, whole);
      clashesSeen += whole.size;
      const loaded = await answers(new ProjectionNamespace(binding), docIds);
      expectSameAnswers(docIds, loaded.fast, loaded.whole);
    }
    expect(clashesSeen).toBeGreaterThan(0);
  },
);
