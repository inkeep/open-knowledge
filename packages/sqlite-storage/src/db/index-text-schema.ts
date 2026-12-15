import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const folders = sqliteTable(
  'folders',
  {
    folderId: text('folder_id').primaryKey().notNull(),
    projectId: text('brain_id').notNull(),
    parentFolderId: text('parent_folder_id'),
    name: text('name').notNull(),
    deletedAt: integer('deleted_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('folders_parent').on(table.parentFolderId)],
);

export const docs = sqliteTable(
  'docs',
  {
    docId: text('doc_id').primaryKey().notNull(),
    projectId: text('brain_id').notNull(),
    parentFolderId: text('parent_folder_id'),
    name: text('name').notNull(),
    deletedAt: integer('deleted_at'),
    currentEpoch: text('current_epoch').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('docs_parent').on(table.parentFolderId)],
);

export const assets = sqliteTable(
  'assets',
  {
    assetId: text('asset_id').primaryKey().notNull(),
    projectId: text('brain_id').notNull(),
    parentFolderId: text('parent_folder_id'),
    name: text('name').notNull(),
    ext: text('ext').notNull(),
    deletedAt: integer('deleted_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('assets_parent').on(table.parentFolderId)],
);

export const docMdHeads = sqliteTable('doc_md_heads', {
  docId: text('doc_id').primaryKey().notNull(),
  epoch: text('epoch').notNull(),
  seq: integer('seq').notNull(),
  totalBytes: integer('total_bytes').notNull(),
  chunkCount: integer('chunk_count').notNull(),
});

export const docMdChunks = sqliteTable(
  'doc_md_chunks',
  {
    chunkId: integer('chunk_id').primaryKey().notNull(),
    docId: text('doc_id').notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    mdText: text('md_text').notNull(),
    overlap: text('overlap').notNull().default(''),
  },
  (table) => [uniqueIndex('doc_md_chunks_doc_index').on(table.docId, table.chunkIndex)],
);
