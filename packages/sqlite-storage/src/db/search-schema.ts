import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const searchNameDeletions = sqliteTable(
  'search_name_deletions',
  {
    deletion: text('deletion').notNull(),
    term: text('term').notNull(),
    docId: text('doc_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.deletion, table.term, table.docId] }),
    index('search_name_deletions_doc').on(table.docId),
  ],
);

export const searchDocuments = sqliteTable('search_documents', {
  docId: text('doc_id').primaryKey().notNull(),
  epoch: text('epoch').notNull(),
  seq: integer('seq').notNull(),
  title: text('title').notNull(),
});
