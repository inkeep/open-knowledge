import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { AssetVersionIdSchema, formatUploadEtag } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { applyLocalBrainMigrations } from '../../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../../db/open.ts';
import { MissingWriterPrincipalError } from '../../doclog/writer-columns.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry.ts';
import { listAssetVersions } from './asset-versions.test-helper.ts';
import {
  type AssetVersionAppend,
  appendAssetVersion,
  readAssetVersion,
  readAssetVersionEntryByEtag,
} from './asset-versions.ts';

const minting = vi.hoisted(() => ({ value: undefined as 'legacy' | 'prefixed' | undefined }));

vi.mock('../../../../core/src/resource-id-minting.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../core/src/resource-id-minting.ts')>();
  return {
    get RESOURCE_ID_MINTING() {
      return minting.value ?? actual.RESOURCE_ID_MINTING;
    },
  };
});

const SHA = { a: 'aa'.repeat(32), b: 'bb'.repeat(32), c: 'cc'.repeat(32) } as const;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
const statements: string[] = [];

beforeEach(async () => {
  statements.length = 0;
  directory = mkdtempSync(join(tmpdir(), 'ok-asset-versions-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), {
    interceptor: (text) => statements.push(text),
  });
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
});

afterEach(() => {
  minting.value = undefined;
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function createFile(filename: string): Promise<string> {
  const created = await registry.createAsset({
    folder: 'media',
    filename,
    ext: 'png',
    sha256: SHA.a,
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'member-1',
    uploadedVia: 'versions-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`expected ${filename} to be created`);
  return created.record.assetId;
}

function version(assetId: string, overrides: Partial<AssetVersionAppend> = {}): AssetVersionAppend {
  return {
    assetId,
    sha256: SHA.a,
    digestKind: 'sha256',
    partSize: null,
    storedKey: `assets/sha256-${SHA.a}.png`,
    ext: 'png',
    contentType: 'image/png',
    byteLength: 3,
    name: 'logo.png',
    executable: false,
    scanVerdict: 'not-scanned',
    source: 'upload',
    session: 'session-1',
    writer: undefined,
    createdAt: 100,
    ...overrides,
  } as AssetVersionAppend;
}

test('versions appended for one file are numbered 1, 2 and 3 beside another file and read back as written', async () => {
  const assetId = await createFile('logo.png');
  const written = [
    version(assetId),
    version(assetId, {
      sha256: SHA.b,
      digestKind: 'sha256-parts',
      partSize: 8_388_608,
      storedKey: 'upload-0b6f3a3e-6a53-4a8e-9a8d-6a1f1e2d3c4b',
      ext: 'jpg',
      contentType: 'image/jpeg',
      byteLength: 9_000_000,
      name: 'logo.jpg',
      executable: true,
      scanVerdict: 'flagged',
      source: 'agent',
      session: 'session-2',
      createdAt: 200,
    }),
    version(assetId, {
      sha256: SHA.a,
      source: 'restored',
      restoredFromSeq: 1,
      session: 'session-3',
      createdAt: 300,
    }),
  ];
  const other = await createFile('other.png');
  const appended = await db.transaction((tx) =>
    written.map((entry) => {
      appendAssetVersion(tx, version(other, { name: 'other.png' }));
      return appendAssetVersion(tx, entry);
    }),
  );
  expect(appended.map((row) => row.seq)).toEqual([1, 2, 3]);
  expect(new Set(appended.map((row) => row.versionId)).size).toBe(3);
  const read = await db.transaction((tx) =>
    appended.map((row) => readAssetVersion(tx, { assetId, versionId: row.versionId })),
  );
  expect(read).toEqual(
    written.map(({ writer: _writer, ...entry }, index) => ({
      ...entry,
      restoredFromSeq: entry.restoredFromSeq ?? null,
      seq: index + 1,
      versionId: appended[index]?.versionId,
    })),
  );
  for (const row of appended) expect(AssetVersionIdSchema.parse(row.versionId)).toBe(row.versionId);
});

test('with the switch off, files and their versions keep the id shapes minted before prefixed ids', async () => {
  minting.value = 'legacy';
  const assetId = await createFile('logo.png');
  const appended = await db.transaction((tx) => appendAssetVersion(tx, version(assetId)));
  expect(assetId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(appended.versionId).toMatch(/^[0-9a-f]{32}$/);
  expect(AssetVersionIdSchema.parse(appended.versionId)).toBe(appended.versionId);
});

test('with the switch on, files and their versions get prefixed asset and asset version ids', async () => {
  minting.value = 'prefixed';
  const assetId = await createFile('logo.png');
  const appended = await db.transaction((tx) => appendAssetVersion(tx, version(assetId)));
  expect(parseResourceId(assetId)).toEqual({ form: 'prefixed', kind: 'asset' });
  expect(parseResourceId(appended.versionId)).toEqual({ form: 'prefixed', kind: 'assetVersion' });
  expect(AssetVersionIdSchema.parse(appended.versionId)).toBe(appended.versionId);
});

test('a version written with an empty stored key records the leaf its bytes are stored under', async () => {
  const assetId = await createFile('logo.png');
  const appended = await db.transaction((tx) =>
    appendAssetVersion(tx, version(assetId, { storedKey: '', sha256: SHA.c, ext: 'gif' })),
  );
  expect(appended.storedKey).toBe(`assets/sha256-${SHA.c}.gif`);
});

test('paging newest first returns each version once when a version is recorded between page reads', async () => {
  const assetId = await createFile('logo.png');
  await db.transaction((tx) => {
    for (let index = 0; index < 5; index += 1)
      appendAssetVersion(tx, version(assetId, { createdAt: 100 + index }));
  });
  const first = await db.transaction((tx) => listAssetVersions(tx, { assetId, limit: 2 }));
  await db.transaction((tx) => appendAssetVersion(tx, version(assetId, { createdAt: 900 })));
  const second = await db.transaction((tx) =>
    listAssetVersions(tx, { assetId, limit: 2, beforeSeq: first.nextBeforeSeq ?? 0 }),
  );
  const third = await db.transaction((tx) =>
    listAssetVersions(tx, { assetId, limit: 2, beforeSeq: second.nextBeforeSeq ?? 0 }),
  );
  expect([first, second, third].map((page) => page.items.map((row) => row.seq))).toEqual([
    [5, 4],
    [3, 2],
    [1],
  ]);
  expect(third.nextBeforeSeq).toBeNull();
  const fresh = await db.transaction((tx) => listAssetVersions(tx, { assetId, limit: 2 }));
  expect(fresh.items.map((row) => row.seq)).toEqual([6, 5]);
});

test('the count on every page, at limits 1, 2 and 4, is the number of versions a full walk of that file returns, leaving out another file’s versions', async () => {
  const assetId = await createFile('logo.png');
  const other = await createFile('other.png');
  await db.transaction((tx) => {
    for (let index = 0; index < 5; index += 1) appendAssetVersion(tx, version(assetId));
    for (let index = 0; index < 3; index += 1)
      appendAssetVersion(tx, version(other, { name: 'other.png' }));
  });

  for (const limit of [1, 2, 4]) {
    const seqs: number[] = [];
    const counts: (number | undefined)[] = [];
    let beforeSeq: number | undefined;
    do {
      const page = await registry.listAssetVersionHistory({
        assetId,
        limit,
        includeTotalCount: true,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      });
      seqs.push(...page.items.map((row) => row.seq));
      counts.push(page.totalCount);
      beforeSeq = page.nextBeforeSeq ?? undefined;
    } while (beforeSeq !== undefined);
    expect(seqs, `limit ${limit}`).toEqual([5, 4, 3, 2, 1]);
    expect(counts, `limit ${limit}`).toEqual(counts.map(() => 5));
  }
  expect(
    await registry.listAssetVersionHistory({ assetId: other, limit: 1, includeTotalCount: true }),
  ).toMatchObject({ totalCount: 3 });
});

test('a page read without includeTotalCount, or with it false, carries no count', async () => {
  const assetId = await createFile('logo.png');
  await db.transaction((tx) => appendAssetVersion(tx, version(assetId)));
  for (const includeTotalCount of [undefined, false])
    expect(
      await registry.listAssetVersionHistory({
        assetId,
        limit: 2,
        ...(includeTotalCount === undefined ? {} : { includeTotalCount }),
      }),
    ).not.toHaveProperty('totalCount');
});

test('the newest-first page read searches the file and sequence key instead of scanning versions', async () => {
  const assetId = await createFile('logo.png');
  const other = await createFile('other.png');
  await db.transaction((tx) => {
    for (let index = 0; index < 3; index += 1) {
      appendAssetVersion(tx, version(assetId));
      appendAssetVersion(tx, version(other, { name: 'other.png' }));
    }
  });
  statements.length = 0;
  await db.transaction((tx) => listAssetVersions(tx, { assetId, limit: 2, beforeSeq: 3 }));
  const pageRead = statements.find((text) => /FROM asset_versions\s+WHERE/.test(text));
  if (pageRead === undefined) throw new Error('the page read never reached SQLite');
  const plan = (
    await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${pageRead}`, [assetId, 3, 3])
  ).rows.map((row) => row.detail);
  expect(
    plan.some((detail) => /^SEARCH asset_versions USING .*\(asset_id=\? AND seq<\?\)/.test(detail)),
  ).toBe(true);
  expect(plan.filter((detail) => detail.startsWith('SCAN asset_versions'))).toEqual([]);
  expect(plan.filter((detail) => /TEMP B-TREE/.test(detail))).toEqual([]);
});

test('a version read by ETag uses the file and digest index', async () => {
  const assetId = await createFile('logo.png');
  await db.transaction((tx) => {
    for (const sha256 of [SHA.a, SHA.b, SHA.c, SHA.a])
      appendAssetVersion(tx, version(assetId, { sha256 }));
  });
  statements.length = 0;
  const found = await db.transaction((tx) =>
    readAssetVersionEntryByEtag(tx, {
      assetId,
      etag: formatUploadEtag({ kind: 'sha256', value: SHA.a }),
    }),
  );
  expect(found?.seq).toBe(4);
  const digestRead = statements.find((text) => /WHERE asset_id = \$1 AND sha256 = \$2/.test(text));
  if (digestRead === undefined) throw new Error('the digest read never reached SQLite');
  const plan = (
    await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${digestRead}`, [assetId, SHA.a])
  ).rows.map((row) => row.detail);
  expect(
    plan.some((detail) =>
      /^SEARCH asset_versions USING .*\(asset_id=\? AND sha256=\?\)/.test(detail),
    ),
  ).toBe(true);
  expect(plan.filter((detail) => detail.startsWith('SCAN asset_versions'))).toEqual([]);
  expect(plan.filter((detail) => /TEMP B-TREE/.test(detail))).toEqual([]);
});

test('deleting a file keeps its versions, and a purge can still delete them in any order', async () => {
  const assetId = await createFile('logo.png');
  await db.transaction((tx) => {
    appendAssetVersion(tx, version(assetId));
    appendAssetVersion(tx, version(assetId, { sha256: SHA.b }));
    appendAssetVersion(tx, version(assetId, { source: 'restored', restoredFromSeq: 1 }));
  });
  const deleted = await registry.deleteAssetRecord({
    path: 'media/logo.png',
    attribution: { actor: 'member-1', session: 'session-1', summary: undefined },
  });
  expect(deleted).toEqual({
    ok: true,
    path: 'media/logo.png',
    tombstone: { scope: 'asset', assetId: expect.any(String), deletedAt: expect.any(Number) },
  });
  expect(registry.resolveAssetId(assetId)).toBeUndefined();
  const kept = await db.transaction((tx) => listAssetVersions(tx, { assetId, limit: 10 }));
  expect(kept.items.map((row) => row.seq)).toEqual([3, 2, 1]);
  await db.query('DELETE FROM asset_versions WHERE asset_id = $1 AND seq = 1', [assetId]);
  await db.query('DELETE FROM asset_versions WHERE asset_id = $1', [assetId]);
  const purged = await db.transaction((tx) => listAssetVersions(tx, { assetId, limit: 10 }));
  expect(purged.items).toEqual([]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});

async function storedWriters(assetId: string) {
  const stored = await db.query<Record<string, string | null>>(
    `SELECT principal_id, actor_client_id, actor_connection_type, actor_session_id,
       actor_session_name FROM asset_versions WHERE asset_id = $1 ORDER BY seq`,
    [assetId],
  );
  return stored.rows;
}

test('a version stores the five writer values of whoever wrote it, and nulls when none were resolved', async () => {
  const assetId = await createFile('logo.png');
  await db.transaction((tx) => {
    appendAssetVersion(
      tx,
      version(assetId, {
        writer: {
          principalId: 'member-1',
          clientId: 'ok-cli',
          connectionType: 'desktop_acp_cli',
          sessionId: 'thread-4',
          sessionName: 'Claude Code',
        },
      }),
    );
    appendAssetVersion(tx, version(assetId, { sha256: SHA.b }));
  });
  expect(await storedWriters(assetId)).toEqual([
    {
      principal_id: 'member-1',
      actor_client_id: 'ok-cli',
      actor_connection_type: 'desktop_acp_cli',
      actor_session_id: 'thread-4',
      actor_session_name: 'Claude Code',
    },
    {
      principal_id: null,
      actor_client_id: null,
      actor_connection_type: null,
      actor_session_id: null,
      actor_session_name: null,
    },
  ]);
});

test.each([[''], ['  ']])(
  'a version whose writer names no person (%j) is refused and records nothing',
  async (principalId) => {
    const assetId = await createFile('logo.png');
    await expect(
      db.transaction((tx) =>
        appendAssetVersion(
          tx,
          version(assetId, {
            writer: {
              principalId,
              clientId: null,
              connectionType: 'browser',
              sessionId: null,
              sessionName: null,
            },
          }),
        ),
      ),
    ).rejects.toThrow(MissingWriterPrincipalError);
    expect(await storedWriters(assetId)).toEqual([]);
  },
);
