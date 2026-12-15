import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { LINK_PAGE_STATE, type LinkPageState } from './link-page-state.ts';
import { docs } from './schema.ts';

export const lgDoc = sqliteTable(
  'lg_doc',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    docId: text('doc_id')
      .notNull()
      .unique('lg_doc_doc_id_unique')
      .references(() => docs.docId),
    name: text('name').notNull().unique('lg_doc_name_unique'),
    sortPath: text('sort_path').notNull().default(''),
    idKey: text('id_key').notNull(),
    pathSlug: text('path_slug'),
    baseSlug: text('base_slug'),
    indexed: integer('indexed')
      .$type<LinkPageState>()
      .notNull()
      .default(LINK_PAGE_STATE.unmirrored),
    title: text('title'),
    meta: text('meta'),
    links: text('links').notNull().default('[]'),
    deps: text('deps').notNull().default('[]'),
    tagsLit: text('tags_lit').notNull().default('[]'),
  },
  (t) => [
    index('lg_doc_id_key').on(t.idKey),
    index('lg_doc_sort_path').on(t.sortPath),
    index('lg_doc_path_slug').on(t.pathSlug).where(sql`${t.pathSlug} is not null`),
    index('lg_doc_base_slug').on(t.baseSlug).where(sql`${t.baseSlug} is not null`),
  ],
);

export const lgEdge = sqliteTable(
  'lg_edge',
  {
    sourceId: integer('source_id').notNull(),
    target: text('target').notNull(),
    targetId: integer('target_id'),
    anchor: text('anchor'),
    form: text('form').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.target] }), index('lg_edge_target').on(t.target)],
);

export const lgExt = sqliteTable(
  'lg_ext',
  {
    sourceId: integer('source_id').notNull(),
    url: text('url').notNull(),
    label: text('label'),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.url] }), index('lg_ext_url').on(t.url)],
);

export const lgDep = sqliteTable(
  'lg_dep',
  {
    key: text('key').notNull(),
    sourceId: integer('source_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.sourceId] })],
);

export const lgTag = sqliteTable(
  'lg_tag',
  {
    tag: text('tag').notNull(),
    sourceId: integer('source_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tag, t.sourceId] })],
);

export const linkResolveQueue = sqliteTable(
  'link_resolve_queue',
  {
    sourceId: integer('source_id').primaryKey(),
    enqueuedAt: integer('enqueued_at').notNull(),
    availableAt: integer('available_at').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    index('link_resolve_queue_available').on(t.availableAt),
    index('link_resolve_queue_attempts').on(t.attempts),
  ],
);

export const linkResolvePending = sqliteTable(
  'link_resolve_pending',
  {
    chunkId: integer('chunk_id').primaryKey({ autoIncrement: true }),
    kind: text('kind', { enum: ['keys', 'docs'] }).notNull(),
    items: text('items').notNull(),
    availableAt: integer('available_at').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    index('link_resolve_pending_available').on(t.availableAt),
    check('link_resolve_pending_kind', sql`${t.kind} IN ('keys', 'docs')`),
  ],
);

export const lgState = sqliteTable('lg_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const lgMirrorWait = sqliteTable(
  'lg_mirror_wait',
  {
    cause: text('cause', { enum: ['import', 'backfill', 'rename'] }).notNull(),
    docId: text('doc_id').notNull(),
    epoch: text('epoch').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.cause, t.docId] })],
);

export const lgRename = sqliteTable('lg_rename', {
  renameId: text('rename_id').primaryKey(),
  expiresAt: integer('expires_at').notNull(),
});

export const lgBackfillRetry = sqliteTable('lg_backfill_retry', {
  docId: text('doc_id').primaryKey(),
  attempts: integer('attempts').notNull(),
  availableAt: integer('available_at').notNull(),
});
