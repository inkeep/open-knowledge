import type { BrainQueryable } from './contract.ts';

export interface FeedAfterSymlinkKind {
  readonly symlinkRows: number;
  readonly unknownKindRefusal: string | null;
  readonly unknownBackfillKindRefusal: string | null;
  readonly stampedKinds: readonly string[];
}

async function refusal(db: BrainQueryable, sql: string): Promise<string | null> {
  try {
    await db.query(sql);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function exerciseFeedAfterSymlinkKind(
  db: BrainQueryable,
): Promise<FeedAfterSymlinkKind> {
  await db.query(
    "INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted) VALUES ('symlink', 'link-a', 4, 104, 0)",
  );
  const symlinkRows = (
    await db.query<{ n: number }>("SELECT count(*) AS n FROM brain_feed WHERE kind = 'symlink'")
  ).rows[0]?.n;
  const unknownKindRefusal = await refusal(
    db,
    "INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted) VALUES ('page', 'x', 5, 105, 0)",
  );
  const unknownBackfillKindRefusal = await refusal(
    db,
    "UPDATE brain_feed_state SET backfill_kind = 'page' WHERE id = 1",
  );
  await db.query('UPDATE brain_feed_state SET enabled = 1, head_pos = 4 WHERE id = 1');
  const before = (await db.query<{ n: number }>('SELECT max(feed_pos) AS n FROM brain_feed'))
    .rows[0]?.n;
  await db.query(
    "INSERT INTO folders (folder_id, brain_id, name) VALUES ('folder-new', 'p', 'new-folder')",
  );
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('doc-new', 'p', 'new-doc', 'epoch-1')",
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length,
       content_type, uploaded_by)
     VALUES ('asset-new', 'p', 'pic', 'pic', 'png', '${'a'.repeat(64)}', 1, 'image/png', 'u')`,
  );
  const stampedKinds = (
    await db.query<{ kind: string }>(
      'SELECT kind FROM brain_feed WHERE feed_pos > $1 ORDER BY feed_pos',
      [before ?? 0],
    )
  ).rows.map(({ kind }) => kind);
  return {
    symlinkRows: Number(symlinkRows),
    unknownKindRefusal,
    unknownBackfillKindRefusal,
    stampedKinds,
  };
}
