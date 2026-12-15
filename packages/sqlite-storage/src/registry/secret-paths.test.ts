import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'secret-paths-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let marker = 0;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-registry-secret-paths-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function storeFile(path: string): Promise<void> {
  const slash = path.lastIndexOf('/');
  const created = await registry.createAsset({
    folder: slash < 0 ? '' : path.slice(0, slash),
    filename: path.slice(slash + 1),
    ext: 'text',
    sha256: (marker++).toString(16).padStart(64, '0'),
    byteLength: 1,
    contentType: 'application/octet-stream',
    uploadedBy: 'tester',
    uploadedVia: 'secret-paths-test',
    now: new Date(10),
  });
  expect(created, path).toMatchObject({ ok: true });
}

function storedFiles(): string[] {
  return registry
    .folderGraph()
    .flatMap((node) => node.assets ?? [])
    .map((asset) => asset.path)
    .sort();
}

function folders(): string[] {
  return registry
    .folderGraph()
    .map((node) => node.path)
    .filter((path) => path !== '')
    .sort();
}

const SECRET_FILES = ['.envrc', '.env', 'id_rsa', 'config/.env.local'] as const;

describe('the registry never brings a path into the secret floor', () => {
  test('a text document is never created at a secret name, and src/env.ts is', async () => {
    for (const name of SECRET_FILES) {
      expect(await registry.create(storedDocumentPath(name), attribution), name).toEqual({
        ok: false,
        reason: 'secret-path',
      });
    }
    expect(await registry.create(storedDocumentPath('src/env.ts'), attribution)).toMatchObject({
      ok: true,
    });
    expect(registry.list()).toEqual(['src/env.ts']);
  });

  test('a page whose file name is a secret name is refused, and one that only resembles it is created', async () => {
    expect(await registry.create(storedDocumentPath('.env.md'), attribution)).toEqual({
      ok: false,
      reason: 'secret-path',
    });
    expect(await registry.create(storedDocumentPath('.envrc.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(registry.list()).toEqual(['.envrc.md']);
  });

  test('a folder is never created inside a secret-bearing folder', async () => {
    expect(await registry.createFolder({ path: 'home/.ssh', attribution })).toEqual({
      ok: false,
      reason: 'secret-path',
    });
    expect(folders()).toEqual([]);
  });

  test('a stored file is never renamed onto a secret name, and keeps its path', async () => {
    await storeFile('notes/a.txt');
    for (const toPath of [...SECRET_FILES, 'keys/server.key', '.ssh/a.txt']) {
      expect(
        await registry.renameAssetRecord({ fromPath: 'notes/a.txt', toPath, attribution }),
        toPath,
      ).toEqual({ ok: false, reason: 'secret-path' });
    }
    expect(
      await registry.renameAssetRecord({
        fromPath: 'notes/a.txt',
        toPath: 'src/env.ts',
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(storedFiles()).toEqual(['src/env.ts']);
  });

  test('a stored .key file, whose bytes the rename cannot read, can still be renamed to another .key name', async () => {
    await storeFile('decks/q3.key');
    expect(
      await registry.renameAssetRecord({
        fromPath: 'decks/q3.key',
        toPath: 'decks/q3-final.key',
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(storedFiles()).toEqual(['decks/q3-final.key']);
    expect(
      await registry.renameAssetRecord({
        fromPath: 'decks/q3-final.key',
        toPath: '.env',
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'secret-path' });
    expect(storedFiles()).toEqual(['decks/q3-final.key']);
  });

  test('a document is never renamed onto a secret name', async () => {
    expect(await registry.create(storedDocumentPath('notes/draft'), attribution)).toMatchObject({
      ok: true,
    });
    for (const to of SECRET_FILES) {
      expect(
        await registry.rename({
          scope: 'doc',
          from: storedDocumentPath('notes/draft'),
          to: storedDocumentPath(to),
          attribution,
        }),
        to,
      ).toEqual({ ok: false, reason: 'secret-path' });
    }
    expect(registry.list()).toEqual(['notes/draft']);
  });

  test('a folder is never renamed into a secret-bearing folder or onto a secret path for a file inside it', async () => {
    await storeFile('cfg/gh/hosts.yml');
    expect(await registry.create(storedDocumentPath('keys/readme.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(
      await registry.rename({ scope: 'subtree', from: 'cfg', to: '.config', attribution }),
    ).toEqual({ ok: false, reason: 'secret-path' });
    expect(
      await registry.rename({ scope: 'subtree', from: 'keys', to: 'home/.ssh', attribution }),
    ).toEqual({ ok: false, reason: 'secret-path' });
    expect(storedFiles()).toEqual(['cfg/gh/hosts.yml']);
    expect(registry.list()).toEqual(['keys/readme.md']);
    expect(
      await registry.rename({ scope: 'subtree', from: 'cfg', to: 'settings', attribution }),
    ).toMatchObject({ ok: true });
    expect(storedFiles()).toEqual(['settings/gh/hosts.yml']);
  });
});
