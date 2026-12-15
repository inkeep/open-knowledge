import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { SymlinkTargetKind } from './schema.ts';

export { brainIndexState, brainIndexTarget } from './index-core-schema.ts';
export { assets, docMdChunks, docMdHeads, docs, folders } from './index-text-schema.ts';

export const docStoredHeads = sqliteTable('doc_stored_heads', {
  docId: text('doc_id').primaryKey().notNull(),
  contentModifiedAt: integer('content_modified_at').notNull(),
  logSeq: integer('log_seq'),
  mirrorEpoch: text('mirror_epoch'),
  mirrorSeq: integer('mirror_seq'),
  mirrorBytes: integer('mirror_bytes'),
});

export const assetFiles = sqliteTable('asset_files', {
  assetId: text('asset_id').primaryKey().notNull(),
  sha256: text('sha256').notNull(),
  digestKind: text('digest_kind').notNull(),
  partSize: integer('part_size'),
  storedKey: text('stored_key').notNull(),
  byteLength: integer('byte_length').notNull(),
  contentType: text('content_type').notNull(),
  executable: integer('executable').notNull(),
  scanVerdict: text('scan_verdict').notNull(),
  contentModifiedAt: integer('content_modified_at').notNull(),
});

export const docTextFlags = sqliteTable('doc_text_flags', {
  docId: text('doc_id').primaryKey().notNull(),
  epoch: text('epoch').notNull(),
  seq: integer('seq').notNull(),
  plainAscii: integer('plain_ascii').notNull(),
});

export const symlinks = sqliteTable(
  'symlinks',
  {
    symlinkId: text('symlink_id').primaryKey().notNull(),
    projectId: text('brain_id').notNull(),
    parentFolderId: text('parent_folder_id'),
    name: text('name').notNull(),
    target: text('target').notNull(),
    targetKind: text('target_kind').$type<SymlinkTargetKind>().notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('symlinks_parent').on(table.parentFolderId)],
);
