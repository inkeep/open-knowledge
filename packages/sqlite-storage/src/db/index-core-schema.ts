import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const brainIndexState = sqliteTable(
  'brain_index_state',
  {
    id: integer('id').primaryKey(),
    name: text('name').notNull(),
    projectId: text('brain_id').notNull(),
    role: text('role').notNull(),
    gen: integer('gen').notNull(),
    roleRevision: integer('role_revision').notNull(),
    feedId: text('feed_id'),
    cursor: integer('cursor').notNull().default(0),
    head: integer('head').notNull().default(0),
    built: integer('built').notNull().default(0),
    resyncs: integer('resyncs').notNull().default(0),
    lastPullAt: integer('last_pull_at'),
    lastResyncReason: text('last_resync_reason'),
    waitingReason: text('waiting_reason'),
    reconcileKind: text('reconcile_kind').notNull().default('asset'),
    reconcileId: text('reconcile_id').notNull().default(''),
    reconciledAt: integer('reconciled_at'),
    failedPasses: integer('failed_passes').notNull().default(0),
  },
  (table) => [check('project_index_state_singleton', sql`${table.id} = 1`)],
);

export const brainIndexTarget = sqliteTable(
  'brain_index_target',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull().default(0),
    feedId: text('feed_id'),
    throughPos: integer('through_pos'),
    dueAt: integer('due_at'),
  },
  (table) => [check('project_index_target_singleton', sql`${table.id} = 1`)],
);
