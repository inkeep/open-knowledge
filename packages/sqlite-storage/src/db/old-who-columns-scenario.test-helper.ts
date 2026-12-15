import type { BrainQueryable } from './contract.ts';

export const DROPPED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  doc_updates: ['actor', 'principal', 'command_hash', 'command_preview'],
  asset_versions: ['actor', 'on_behalf_of'],
  catalog_events: ['actor', 'on_behalf_of'],
  doc_log_state: ['truncated_actor'],
  erased_items: ['created_on_behalf_of', 'deleted_on_behalf_of'],
};

export async function columnsOf(db: BrainQueryable, table: string): Promise<string[]> {
  return (
    await db.query<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
  ).rows.map((row) => row.name);
}

export async function docUpdateSchemaObjects(db: BrainQueryable): Promise<Record<string, string>> {
  const rows = (
    await db.query<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master
        WHERE sql IS NOT NULL AND type <> 'table' AND (tbl_name IN ('doc_updates', 'doc_update_chunks') OR sql LIKE '%local_projection_candidates%')
        ORDER BY name`,
    )
  ).rows;
  return Object.fromEntries(rows.map((row) => [row.name, row.sql]));
}
