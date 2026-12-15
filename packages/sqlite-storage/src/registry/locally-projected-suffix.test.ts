import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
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

function snapshotPath(registry: SqliteDocRegistry, id: DocId): string | undefined {
  return registry.catalogSnapshot().find((entry) => entry.id === id)?.path;
}

async function created(
  registry: SqliteDocRegistry,
  name: DocumentPath,
): Promise<{ readonly id: DocId; readonly path: DocumentPath }> {
  const result = await registry.create(name, attribution);
  if (!result.ok) throw new Error(`create ${name} refused: ${result.reason}`);
  return result;
}

test('on a locally projected brain an svg page is stored, reported and reloaded as Markdown', async () => {
  const registry = await openRegistry(true);
  const { id } = await created(registry, storedDocumentPath('img/logo.svg'));

  expect(registry.pathForId(id)).toBe('img/logo.svg.md');
  expect(snapshotPath(registry, id)).toBe('img/logo.svg.md');
  expect(await storedName(id)).toBe('logo.svg.md');

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(reopened.pathForId(id)).toBe('img/logo.svg.md');
  expect(snapshotPath(reopened, id)).toBe('img/logo.svg.md');
});

test('on a locally projected brain a rename keeps the stored class and never stores an svg as text-only', async () => {
  const registry = await openRegistry(true);
  const { id: svg, path: svgPath } = await created(registry, storedDocumentPath('logo.svg'));
  const { id: mermaid, path: mermaidPath } = await created(
    registry,
    storedDocumentPath('flow.mmd'),
  );
  expect(await storedName(mermaid)).toBe('flow.mmd');

  expect(
    await registry.rename({
      scope: 'doc',
      from: svgPath,
      to: storedDocumentPath('diagram.mmd.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await registry.rename({
      scope: 'doc',
      from: mermaidPath,
      to: storedDocumentPath('flow.svg'),
      attribution,
    }),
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
        storedDocumentPath('icon.svg'),
        storedDocumentPath('logo.png'),
        storedDocumentPath('flow.mmd'),
      ],
      createdAssets: [],
      attribution,
    },
  );
  const storedNameAt = async (path: DocumentPath) => {
    const id = registry.idForPath(path);
    if (id === undefined) throw new Error(`exec created no ${path} page`);
    return storedName(id);
  };

  expect(registry.idForPath(storedDocumentPath('icon.svg'))).toBeUndefined();
  expect(await storedNameAt(storedDocumentPath('icon.svg.md'))).toBe('icon.svg.md');
  expect(registry.idForPath(storedDocumentPath('logo.png'))).toBeUndefined();
  expect(await storedNameAt(storedDocumentPath('logo.png.md'))).toBe('logo.png.md');
  expect(await storedNameAt(storedDocumentPath('flow.mmd'))).toBe('flow.mmd');
});

test('on a locally projected brain an exec rename to a non-document name is stored as Markdown', async () => {
  const registry = await openRegistry(true);
  const { id: page } = await created(registry, storedDocumentPath('note.md'));
  const { id: mermaid } = await created(registry, storedDocumentPath('flow.mmd'));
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
        { from: storedDocumentPath('note.md'), to: storedDocumentPath('logo.png') },
        { from: storedDocumentPath('flow.mmd'), to: storedDocumentPath('chart.mmd') },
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
  const { id: svg } = await created(registry, storedDocumentPath('logo.svg'));
  const { id: png } = await created(registry, storedDocumentPath('logo.png'));

  expect(registry.pathForId(svg)).toBe('logo.svg');
  expect(registry.pathForId(png)).toBe('logo.png');
  expect(snapshotPath(registry, svg)).toBe('logo.svg');
  expect(await storedName(svg)).toBe('logo.svg');
  expect(await storedName(png)).toBe('logo.png');

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(reopened.pathForId(svg)).toBe('logo.svg');
});
