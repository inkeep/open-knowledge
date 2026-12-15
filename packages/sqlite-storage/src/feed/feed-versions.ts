import type { BrainTransaction } from '../db/contract.ts';
import { BRAIN_FEED_KINDS, type BrainFeedKind, type SymlinkTargetKind } from '../db/schema.ts';
import { readBrainFeedState } from './brain-feed.ts';

export const BRAIN_FEED_VERSIONS_LIMIT = 256;
export const BRAIN_FEED_VERSIONS_LIMIT_CEILING = 1024;

const ENTITY_ID_MAX_LENGTH = 512;

export interface BrainFeedKey {
  readonly kind: BrainFeedKind;
  readonly id: string;
}

export const BRAIN_FEED_FIRST_KEY: BrainFeedKey = { kind: BRAIN_FEED_KINDS[0], id: '' };

export interface BrainFeedVersionsRequest {
  readonly after?: BrainFeedKey;
  readonly limit?: number;
}

export interface BrainFeedDocVersion {
  readonly kind: 'doc';
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
  readonly currentEpoch: string;
  readonly mirror: { readonly epoch: string; readonly seq: number } | null;
}

export interface BrainFeedFolderVersion {
  readonly kind: 'folder';
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
}

export interface BrainFeedAssetVersion {
  readonly kind: 'asset';
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly ext: string;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
}

export interface BrainFeedSymlinkVersion {
  readonly kind: 'symlink';
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly target: string;
  readonly targetKind: SymlinkTargetKind;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
}

export type BrainFeedLiveVersion =
  | BrainFeedDocVersion
  | BrainFeedFolderVersion
  | BrainFeedAssetVersion
  | BrainFeedSymlinkVersion;

export interface BrainFeedEntityVersion extends BrainFeedKey {
  readonly feedPos: number | null;
  readonly feedDeleted: boolean;
  readonly live: BrainFeedLiveVersion | null;
}

export type BrainFeedVersionsResult =
  | {
      readonly verdict: 'ok';
      readonly feedId: string;
      readonly head: number;
      readonly backfillComplete: boolean;
      readonly entities: readonly BrainFeedEntityVersion[];
      readonly more: boolean;
    }
  | { readonly verdict: 'unavailable'; readonly reason: 'feed-disabled' | 'feed-suspended' };

function isFeedKind(value: unknown): value is BrainFeedKind {
  return (BRAIN_FEED_KINDS as readonly unknown[]).includes(value);
}

export function parseBrainFeedVersionsRequest(input: unknown): {
  readonly after: BrainFeedKey;
  readonly limit: number;
} {
  if (typeof input !== 'object' || input === null)
    throw new TypeError('feedVersions takes one request object');
  const { after, limit } = input as Record<string, unknown>;
  let key = BRAIN_FEED_FIRST_KEY;
  if (after !== undefined) {
    const { kind, id } = (typeof after === 'object' && after !== null ? after : {}) as Record<
      string,
      unknown
    >;
    if (!isFeedKind(kind) || typeof id !== 'string' || id.length > ENTITY_ID_MAX_LENGTH)
      throw new TypeError(
        `feedVersions after must be a { kind, id } key with kind ${BRAIN_FEED_KINDS.join(', ')}`,
      );
    key = { kind, id };
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  )
    throw new TypeError('feedVersions limit must be a positive whole number when set');
  return {
    after: key,
    limit: Math.min(limit ?? BRAIN_FEED_VERSIONS_LIMIT, BRAIN_FEED_VERSIONS_LIMIT_CEILING),
  };
}

export function compareBrainFeedKeys(a: BrainFeedKey, b: BrainFeedKey): number {
  const byKind = BRAIN_FEED_KINDS.indexOf(a.kind) - BRAIN_FEED_KINDS.indexOf(b.kind);
  if (byKind !== 0) return byKind;
  const left = Array.from(a.id, (char) => char.codePointAt(0) ?? 0);
  const right = Array.from(b.id, (char) => char.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const step = (left[index] ?? 0) - (right[index] ?? 0);
    if (step !== 0) return step;
  }
  return left.length - right.length;
}

const ENTITY_TABLES: Record<BrainFeedKind, { readonly table: string; readonly id: string }> = {
  asset: { table: 'assets', id: 'asset_id' },
  doc: { table: 'docs', id: 'doc_id' },
  folder: { table: 'folders', id: 'folder_id' },
  symlink: { table: 'symlinks', id: 'symlink_id' },
};

function windowIds(
  tx: BrainTransaction,
  kind: BrainFeedKind,
  afterId: string,
  limit: number,
): string[] {
  const { table, id } = ENTITY_TABLES[kind];
  return tx
    .query<{ id: string }>(
      `SELECT id FROM (
         SELECT id FROM (SELECT ${id} AS id FROM ${table} WHERE ${id} > $1 ORDER BY ${id} LIMIT $3)
         UNION
         SELECT id FROM (SELECT entity_id AS id FROM brain_feed
                          WHERE kind = $2 AND entity_id > $1 ORDER BY entity_id LIMIT $3)
       ) ORDER BY id LIMIT $3`,
      [afterId, kind, limit],
    )
    .rows.map((row) => row.id);
}

interface FeedColumns {
  id: string;
  feed_pos: number | null;
  deleted: number | null;
}

interface DocRow extends FeedColumns {
  name: string | null;
  parent_folder_id: string | null;
  deleted_at: number | null;
  updated_at: number | null;
  current_epoch: string | null;
  m_epoch: string | null;
  m_seq: number | null;
}

interface FolderRow extends FeedColumns {
  name: string | null;
  parent_folder_id: string | null;
  deleted_at: number | null;
  updated_at: number | null;
}

interface AssetRow extends FolderRow {
  ext: string | null;
}

interface SymlinkRow extends FolderRow {
  target: string | null;
  target_kind: SymlinkTargetKind | null;
}

type DetailRow = DocRow & AssetRow & SymlinkRow;

const FEED_JOIN = (kind: BrainFeedKind) =>
  `LEFT JOIN brain_feed f ON f.kind = '${kind}' AND f.entity_id = j.value`;

const DETAIL_SQL: Record<BrainFeedKind, string> = {
  doc: `SELECT j.value AS id, f.feed_pos, f.deleted, d.name, d.parent_folder_id,
               d.deleted_at, d.updated_at, d.current_epoch,
               m.epoch AS m_epoch, m.seq AS m_seq
          FROM json_each(?) j ${FEED_JOIN('doc')}
          LEFT JOIN docs d ON d.doc_id = j.value
          LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id AND m.epoch = d.current_epoch`,
  folder: `SELECT j.value AS id, f.feed_pos, f.deleted, o.name, o.parent_folder_id, o.deleted_at,
                  o.updated_at
             FROM json_each(?) j ${FEED_JOIN('folder')}
             LEFT JOIN folders o ON o.folder_id = j.value`,
  asset: `SELECT j.value AS id, f.feed_pos, f.deleted, a.name, a.parent_folder_id, a.ext,
                 a.deleted_at, a.updated_at
            FROM json_each(?) j ${FEED_JOIN('asset')}
            LEFT JOIN assets a ON a.asset_id = j.value`,
  symlink: `SELECT j.value AS id, f.feed_pos, f.deleted, l.name, l.parent_folder_id, l.target,
                   l.target_kind, l.deleted_at, l.updated_at
              FROM json_each(?) j ${FEED_JOIN('symlink')}
              LEFT JOIN symlinks l ON l.symlink_id = j.value`,
};

function nullableNumber(value: number | null): number | null {
  return value == null ? null : Number(value);
}

function liveVersion(kind: BrainFeedKind, row: DetailRow): BrainFeedLiveVersion | null {
  if (row.name === null) return null;
  if (kind === 'doc') {
    if (row.current_epoch === null) return null;
    return {
      kind,
      name: row.name,
      parentFolderId: row.parent_folder_id,
      deletedAt: nullableNumber(row.deleted_at),
      updatedAt: Number(row.updated_at),
      currentEpoch: row.current_epoch,
      mirror:
        row.m_epoch === null || row.m_seq === null
          ? null
          : { epoch: row.m_epoch, seq: Number(row.m_seq) },
    };
  }
  const shared = {
    name: row.name,
    parentFolderId: row.parent_folder_id,
    deletedAt: nullableNumber(row.deleted_at),
    updatedAt: Number(row.updated_at),
  };
  if (kind === 'folder') return { kind, ...shared };
  if (kind === 'asset') return { kind, ...shared, ext: row.ext ?? '' };
  if (row.target === null || row.target_kind === null) return null;
  return { kind, ...shared, target: row.target, targetKind: row.target_kind };
}

function entityVersions(
  tx: BrainTransaction,
  kind: BrainFeedKind,
  ids: readonly string[],
): BrainFeedEntityVersion[] {
  const rows = new Map(
    tx.query<DetailRow>(DETAIL_SQL[kind], [JSON.stringify(ids)]).rows.map((row) => [row.id, row]),
  );
  return ids.map((id) => {
    const row = rows.get(id);
    return {
      kind,
      id,
      feedPos: row === undefined ? null : nullableNumber(row.feed_pos),
      feedDeleted: Number(row?.deleted ?? 0) === 1,
      live: row === undefined ? null : liveVersion(kind, row),
    };
  });
}

export function walkBrainFeedKeys<T extends BrainFeedKey>(
  after: BrainFeedKey,
  limit: number,
  fetch: (kind: BrainFeedKind, afterId: string, limit: number) => readonly T[],
): { readonly items: readonly T[]; readonly more: boolean } {
  const items: T[] = [];
  const kinds = BRAIN_FEED_KINDS.slice(BRAIN_FEED_KINDS.indexOf(after.kind));
  for (const [index, kind] of kinds.entries()) {
    const remaining = limit - items.length;
    const found = fetch(kind, kind === after.kind ? after.id : '', remaining + 1);
    items.push(...found.slice(0, remaining));
    if (found.length > remaining) return { items, more: true };
    if (items.length === limit)
      return {
        items,
        more: kinds.slice(index + 1).some((later) => fetch(later, '', 1).length > 0),
      };
  }
  return { items, more: false };
}

export function readBrainFeedVersions(
  tx: BrainTransaction,
  request: BrainFeedVersionsRequest,
): BrainFeedVersionsResult {
  const state = readBrainFeedState(tx);
  if (!state?.enabled) return { verdict: 'unavailable', reason: 'feed-disabled' };
  if (state.suspended) return { verdict: 'unavailable', reason: 'feed-suspended' };
  const limit = Math.min(
    request.limit ?? BRAIN_FEED_VERSIONS_LIMIT,
    BRAIN_FEED_VERSIONS_LIMIT_CEILING,
  );
  const window = walkBrainFeedKeys(
    request.after ?? BRAIN_FEED_FIRST_KEY,
    limit,
    (kind, afterId, count) => windowIds(tx, kind, afterId, count).map((id) => ({ kind, id })),
  );
  const entities = BRAIN_FEED_KINDS.flatMap((kind) => {
    const ids = window.items.filter((key) => key.kind === kind).map((key) => key.id);
    return ids.length === 0 ? [] : entityVersions(tx, kind, ids);
  });
  return {
    verdict: 'ok',
    feedId: state.feedId,
    head: state.headPos,
    backfillComplete: state.backfillComplete,
    entities,
    more: window.more,
  };
}
