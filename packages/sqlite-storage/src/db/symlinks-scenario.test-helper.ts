import type { BrainQueryable } from './contract.ts';

export const SYMLINKS_EVENTS_AFTER_FILE_NAMES: readonly unknown[] = [
  {
    event_id: 'event-a',
    doc_id: 'doc-a',
    folder_id: null,
    asset_id: null,
    op: 'create',
    from_name: null,
    to_name: 'skills/guide.md',
  },
];

export interface SymlinksAfterMigration {
  readonly linkedEventSymlinkIds: readonly (string | null)[];
  readonly duplicateSiblingRefusal: string | null;
  readonly unknownKindRefusal: string | null;
}

async function refusal(db: BrainQueryable, sql: string): Promise<string | null> {
  try {
    await db.query(sql);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function exerciseSymlinksAfterMigration(
  db: BrainQueryable,
): Promise<SymlinksAfterMigration> {
  await db.query(
    `INSERT INTO symlinks (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
     VALUES ('link-a', 'p', NULL, '.claude', '.claude', 'skills', 'folder')`,
  );
  await db.query(
    `INSERT INTO catalog_events (event_id, brain_id, symlink_id, op, to_name, session, actor_timestamp)
     VALUES ('event-b', 'p', 'link-a', 'create', '.claude', 's', 2)`,
  );
  const duplicateSiblingRefusal = await refusal(
    db,
    `INSERT INTO symlinks (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
     VALUES ('link-b', 'p', NULL, '.CLAUDE', '.claude', 'skills', 'folder')`,
  );
  const unknownKindRefusal = await refusal(
    db,
    `INSERT INTO symlinks (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
     VALUES ('link-c', 'p', 'folder-a', 'x', 'x', 'y', 'symlink')`,
  );
  const linkedEventSymlinkIds = (
    await db.query<{ symlink_id: string | null }>(
      'SELECT symlink_id FROM catalog_events ORDER BY event_id',
    )
  ).rows.map((row) => row.symlink_id);
  return { linkedEventSymlinkIds, duplicateSiblingRefusal, unknownKindRefusal };
}
