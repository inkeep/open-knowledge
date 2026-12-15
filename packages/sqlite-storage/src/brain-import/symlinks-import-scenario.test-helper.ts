import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LeaseHandle } from '@inkeep/openknowledge-server/storage-runtime';
import { expect } from 'vitest';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { buildBrainImportManifest } from './export.ts';
import type { BrainImportBatch, BrainImportManifest } from './format.ts';

export const IMPORT_LINK_ROWS_SQL =
  'SELECT symlink_id, parent_folder_id, name, name_fold, target, target_kind, created_at, updated_at FROM symlinks WHERE deleted_at IS NULL ORDER BY symlink_id';
export const IMPORT_LINK_EVENTS_SQL =
  'SELECT event_id, symlink_id, doc_id, folder_id, op, from_name, to_name FROM catalog_events WHERE symlink_id IS NOT NULL ORDER BY event_id';

export const IMPORT_LINK_OWNER_LOCAL = 'local-11111111-1111-4111-8111-111111111111';

export type ImportLinkRow = Readonly<Record<string, string | number | null>>;

export interface LinkedImportSource {
  readonly manifest: BrainImportManifest;
  readonly batches: readonly BrainImportBatch[];
  readonly links: readonly ImportLinkRow[];
  readonly liveLinkEvents: readonly ImportLinkRow[];
  readonly removedSymlinkId: string;
}

const attribution = { actor: 'link-import', session: 'link-import', summary: undefined };

function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export async function buildLinkedImportSource(): Promise<LinkedImportSource> {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: randomUUID(),
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  let lease: LeaseHandle | undefined = await storage.lease.acquire();
  try {
    const registry = storage.docRegistry;
    for (const path of ['docs/a.md', 'docs/pick.txt', '.agents/skills/s/SKILL.md']) {
      const created = await registry.create(storedDocumentPath(path), attribution);
      if (!created.ok) throw new Error(`fixture create of ${path} failed`);
    }
    const folder = await registry.createFolder({ path: '.claude', attribution });
    if (!folder.ok) throw new Error('fixture folder failed');
    const links = [
      ['notes', 'docs', 'folder'],
      ['docs/b.md', 'a.md', 'page'],
      ['pick.txt', 'docs/pick.txt', 'file'],
      ['.claude/skills', '../.agents/skills', 'folder'],
      ['gone', 'missing', 'unknown'],
      ['old', 'docs', 'folder'],
      ['first', 'docs', 'folder'],
    ] as const;
    for (const [path, target, targetKind] of links) {
      const created = await registry.createSymlink({ path, target, attribution });
      expect(created, path).toMatchObject({ ok: true, record: { targetKind } });
    }
    const removedSymlinkId = (
      await db.query<{ symlink_id: string }>("SELECT symlink_id FROM symlinks WHERE name = 'old'")
    ).rows[0]?.symlink_id;
    if (removedSymlinkId === undefined) throw new Error('fixture link old missing');
    expect(await registry.removeSymlink({ path: 'old', attribution })).toMatchObject({ ok: true });
    expect(
      await registry.renameSymlink({ from: 'first', to: 'renamed', attribution }),
    ).toMatchObject({ ok: true });
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    lease = undefined;
    const liveRows = (await db.query<ImportLinkRow>(IMPORT_LINK_ROWS_SQL)).rows;
    const allEvents = (await db.query<ImportLinkRow>(IMPORT_LINK_EVENTS_SQL)).rows;
    expect(allEvents.some((event) => event.symlink_id === removedSymlinkId)).toBe(true);
    const { manifest, batches } = await buildBrainImportManifest(db, {
      ownerLocalIds: [IMPORT_LINK_OWNER_LOCAL],
      batchBytes: 256 * 1024,
    });
    return {
      manifest: wire(manifest),
      batches: wire(batches),
      links: liveRows,
      liveLinkEvents: allEvents.filter((event) => event.symlink_id !== removedSymlinkId),
      removedSymlinkId,
    };
  } finally {
    await lease?.release();
    db.close();
  }
}

export async function expectLinksImported(
  source: LinkedImportSource,
  read: (sql: string) => Promise<readonly ImportLinkRow[]>,
): Promise<void> {
  expect(source.links.map((row) => [row.name, row.target, row.target_kind])).toEqual(
    expect.arrayContaining([
      ['notes', 'docs', 'folder'],
      ['b.md', 'a.md', 'page'],
      ['pick.txt', 'docs/pick.txt', 'file'],
      ['skills', '../.agents/skills', 'folder'],
      ['gone', 'missing', 'unknown'],
      ['renamed', 'docs', 'folder'],
    ]),
  );
  expect(source.links).toHaveLength(6);
  expect(await read(IMPORT_LINK_ROWS_SQL)).toEqual(source.links);
  const events = await read(IMPORT_LINK_EVENTS_SQL);
  expect(events).toEqual(source.liveLinkEvents);
  expect(events.map((event) => event.op).sort()).toEqual([
    'create',
    'create',
    'create',
    'create',
    'create',
    'create',
    'rename',
  ]);
  expect(events.every((event) => event.doc_id === null && event.folder_id === null)).toBe(true);
}
