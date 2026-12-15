import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISPLACED_VERSION_TTL_MS } from '@inkeep/openknowledge-core';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  forgetDisplacedVersions,
  isDisplacedVersion,
  recordDisplacedVersion,
} from './displaced-versions.ts';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

afterEach(() => {
  vi.useRealTimers();
});

async function ledger(): Promise<NodeProjectDb> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-displaced-versions-')));
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  onTestFinished(async () => {
    try {
      await db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await applyLocalProjectMigrations(db);
  return db;
}

async function ledgerRows(db: NodeProjectDb): Promise<{ workspace_id: string; doc_id: string }[]> {
  return (
    await db.query<{ workspace_id: string; doc_id: string }>(
      'SELECT workspace_id, doc_id FROM local_displaced_versions ORDER BY workspace_id, doc_id',
    )
  ).rows.map((row) => ({ workspace_id: row.workspace_id, doc_id: row.doc_id }));
}

test('an expired version recorded under an earlier workspace id is removed by the next write', async () => {
  const db = await ledger();
  vi.useFakeTimers({ toFake: ['Date'] });
  const earlier = { workspaceId: 'binding:generation-1:1', docId: 'gone' };
  const current = { workspaceId: 'binding:generation-2:1', docId: 'note' };
  await db.transaction((tx) => recordDisplacedVersion(tx, earlier, bytes('one'), bytes('two')));
  vi.setSystemTime(Date.now() + DISPLACED_VERSION_TTL_MS);
  await db.transaction((tx) => recordDisplacedVersion(tx, current, bytes('three'), bytes('four')));
  expect(await ledgerRows(db)).toEqual([
    { workspace_id: current.workspaceId, doc_id: current.docId },
  ]);
});

test('an unexpired version under another workspace id stays until it expires', async () => {
  const db = await ledger();
  const earlier = { workspaceId: 'binding:generation-1:1', docId: 'note' };
  const current = { workspaceId: 'binding:generation-2:1', docId: 'note' };
  await db.transaction((tx) => recordDisplacedVersion(tx, earlier, bytes('one'), bytes('two')));
  await db.transaction((tx) => recordDisplacedVersion(tx, current, bytes('two'), bytes('one')));
  expect(await ledgerRows(db)).toEqual([
    { workspace_id: earlier.workspaceId, doc_id: earlier.docId },
    { workspace_id: current.workspaceId, doc_id: current.docId },
  ]);
  expect(
    await db.transaction((tx) => isDisplacedVersion(tx, earlier, bytes('one')), {
      mode: 'deferred',
    }),
  ).toBe(true);
});

test('forgetting one document removes its versions under every workspace id and keeps other documents', async () => {
  const db = await ledger();
  const earlier = { workspaceId: 'binding:generation-1:1', docId: 'note' };
  const current = { workspaceId: 'binding:generation-2:1', docId: 'note' };
  const other = { workspaceId: 'binding:generation-2:1', docId: 'other' };
  await db.transaction((tx) => recordDisplacedVersion(tx, earlier, bytes('one'), bytes('two')));
  await db.transaction((tx) => recordDisplacedVersion(tx, current, bytes('three'), bytes('four')));
  await db.transaction((tx) => recordDisplacedVersion(tx, other, bytes('five'), bytes('six')));

  await db.transaction((tx) => forgetDisplacedVersions(tx, 'note'));

  expect(await ledgerRows(db)).toEqual([{ workspace_id: other.workspaceId, doc_id: other.docId }]);
});

test('forgetting without a document removes every displaced version', async () => {
  const db = await ledger();
  const note = { workspaceId: 'binding:generation-1:1', docId: 'note' };
  const other = { workspaceId: 'binding:generation-1:1', docId: 'other' };
  await db.transaction((tx) => recordDisplacedVersion(tx, note, bytes('one'), bytes('two')));
  await db.transaction((tx) => recordDisplacedVersion(tx, other, bytes('three'), bytes('four')));

  await db.transaction((tx) => forgetDisplacedVersions(tx));

  expect(await ledgerRows(db)).toEqual([]);
});
