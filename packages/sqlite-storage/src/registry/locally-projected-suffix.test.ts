import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'svg-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-svg-local-projection-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function openRegistry(bound: boolean): Promise<SqliteDocRegistry> {
  if (bound)
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query(
        `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
        VALUES (?, ?, 'g', 1, 'active', '/fixture')`,
        [randomUUID(), brainId],
      );
    });
  return createSqliteDocRegistry({ db, brainId });
}

async function storedName(id: DocId): Promise<string | undefined> {
  const result = await db.query<{ name: string }>('SELECT name FROM docs WHERE doc_id = ?', [id]);
  return result.rows[0]?.name;
}

function snapshotSuffix(registry: SqliteDocRegistry, name: string): string | undefined {
  return registry.catalogSnapshot().find((entry) => entry.name === name)?.suffix;
}

async function created(registry: SqliteDocRegistry, name: string): Promise<DocId> {
  const result = await registry.create(name, '', attribution);
  if (!result.ok) throw new Error(`create ${name} refused: ${result.reason}`);
  return result.id;
}

test('on a locally projected brain an svg page is stored, reported and reloaded as Markdown', async () => {
  const registry = await openRegistry(true);
  const id = await created(registry, 'img/logo.svg');

  expect(registry.pathForId(id)).toBe('img/logo.svg.md');
  expect(snapshotSuffix(registry, 'img/logo.svg')).toBe('.md');
  expect(await storedName(id)).toBe('logo.svg.md');

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(reopened.pathForId(id)).toBe('img/logo.svg.md');
  expect(snapshotSuffix(reopened, 'img/logo.svg')).toBe('.md');
});

test('on a locally projected brain a rename keeps the stored class and never stores an svg as text-only', async () => {
  const registry = await openRegistry(true);
  const svg = await created(registry, 'logo.svg');
  const mermaid = await created(registry, 'flow.mmd');
  expect(await storedName(mermaid)).toBe('flow.mmd');

  expect(
    await registry.rename({ scope: 'doc', from: 'logo.svg', to: 'diagram.mmd', attribution }),
  ).toMatchObject({ ok: true });
  expect(
    await registry.rename({ scope: 'doc', from: 'flow.mmd', to: 'flow.svg', attribution }),
  ).toMatchObject({ ok: true });

  expect(await storedName(svg)).toBe('diagram.mmd.md');
  expect(registry.pathForId(svg)).toBe('diagram.mmd.md');
  expect(await storedName(mermaid)).toBe('flow.svg.md');
  expect(registry.pathForId(mermaid)).toBe('flow.svg.md');

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(reopened.pathForId(svg)).toBe('diagram.mmd.md');
  expect(reopened.pathForId(mermaid)).toBe('flow.svg.md');
});

test('on a locally projected brain an exec-created page keeps an empty suffix only for a text-only file name', async () => {
  const registry = await openRegistry(true);
  await registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`exec plan refused: ${plan.reason}`);
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [
        { name: 'icon.svg', suffix: '' },
        { name: 'logo.png', suffix: '' },
        { name: 'flow.mmd', suffix: '' },
      ],
      createdAssets: [],
      attribution,
    },
  );
  const stored = async (name: string) => {
    const id = registry.idForName(name);
    if (id === undefined) throw new Error(`exec created no ${name} page`);
    return { path: registry.pathForId(id), name: await storedName(id) };
  };

  expect(await stored('icon.svg')).toEqual({ path: 'icon.svg.md', name: 'icon.svg.md' });
  expect(await stored('logo.png')).toEqual({ path: 'logo.png.md', name: 'logo.png.md' });
  expect(await stored('flow.mmd')).toEqual({ path: 'flow.mmd', name: 'flow.mmd' });
});

test('on a locally projected brain an exec rename to a non-document name is stored as Markdown', async () => {
  const registry = await openRegistry(true);
  const page = await created(registry, 'note');
  const mermaid = await created(registry, 'flow.mmd');
  await registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`exec plan refused: ${plan.reason}`);
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [
        { from: 'note', to: 'logo.png', suffix: '' },
        { from: 'flow.mmd', to: 'chart.mmd', suffix: '' },
      ],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      attribution,
    },
  );

  expect(registry.pathForId(page)).toBe('logo.png.md');
  expect(await storedName(page)).toBe('logo.png.md');
  expect(registry.pathForId(mermaid)).toBe('chart.mmd');
  expect(await storedName(mermaid)).toBe('chart.mmd');
});

test('without a local projection an empty suffix is stored as requested', async () => {
  const registry = await openRegistry(false);
  const svg = await created(registry, 'logo.svg');
  const png = await created(registry, 'logo.png');

  expect(registry.pathForId(svg)).toBe('logo.svg');
  expect(registry.pathForId(png)).toBe('logo.png');
  expect(snapshotSuffix(registry, 'logo.svg')).toBe('');
  expect(await storedName(svg)).toBe('logo.svg');
  expect(await storedName(png)).toBe('logo.png');

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(reopened.pathForId(svg)).toBe('logo.svg');
});
