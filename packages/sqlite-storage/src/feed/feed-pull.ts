import type { StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import type { BrainTransaction } from '../db/contract.ts';
import type { AssetDigestKind, BrainFeedKind, SymlinkTargetKind } from '../db/schema.ts';
import { EMPTY_LOG_HEAD } from '../doclog/log-state.ts';
import { readBrainFeedState } from './brain-feed.ts';

export const BRAIN_FEED_PULL_LIMIT = 256;
export const BRAIN_FEED_PULL_LIMIT_CEILING = 1024;
export const BRAIN_FEED_PULL_MAX_BYTES = 2 * 1024 * 1024;
export const BRAIN_FEED_PULL_MAX_BYTES_CEILING = 8 * 1024 * 1024;
export const BRAIN_FEED_CONSUMER_TTL_MS = 24 * 60 * 60 * 1000;

const CONSUMER_NAME_MAX_LENGTH = 200;
const CONSUMER_ROLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FEED_ID_MAX_LENGTH = 64;

export const BRAIN_FEED_RESYNC_REASONS = [
  'feed-disabled',
  'feed-suspended',
  'feed-changed',
  'head-behind',
  'below-prune-floor',
  'unregistered',
  'consumer-retired',
] as const;

export type BrainFeedResyncReason = (typeof BRAIN_FEED_RESYNC_REASONS)[number];

export interface BrainFeedPullRequest {
  readonly consumer: string;
  readonly role: string;
  readonly gen: number;
  readonly feedId?: string;
  readonly after: number;
  readonly limit?: number;
  readonly maxBytes?: number;
}

declare const parsedFeedRequest: unique symbol;

export type ParsedBrainFeedPullRequest = Required<Omit<BrainFeedPullRequest, 'feedId'>> & {
  readonly feedId?: string;
  readonly [parsedFeedRequest]: true;
};

export interface BrainFeedMirrorChunk {
  readonly index: number;
  readonly mdText: string;
  readonly overlap: string;
}

export interface BrainFeedMirror {
  readonly epoch: string;
  readonly seq: number;
  readonly totalBytes: number;
  readonly chunks: readonly BrainFeedMirrorChunk[];
}

interface EntryPosition {
  readonly id: string;
  readonly pos: number;
  readonly stampedAt: number;
}

export interface BrainFeedRemovedEntry extends EntryPosition {
  readonly kind: BrainFeedKind;
  readonly removed: true;
}

export interface BrainFeedDocEntry extends EntryPosition {
  readonly kind: 'doc';
  readonly removed: false;
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
  readonly currentEpoch: string;
  readonly logHead: { readonly epoch: string; readonly seq: number };
  readonly mirror: BrainFeedMirror | null;
  readonly stored: BrainFeedStoredHead;
}

export interface BrainFeedStoredHead {
  readonly contentModifiedAt: number;
  readonly logSeq: number | null;
  readonly mirror: {
    readonly epoch: string;
    readonly seq: number;
    readonly totalBytes: number;
  } | null;
}

export interface BrainFeedAssetFile {
  readonly sha256: string;
  readonly digestKind: AssetDigestKind;
  readonly partSize: number | null;
  readonly storedKey: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly executable: boolean;
  readonly scanVerdict: StoredAssetScanVerdict;
  readonly contentModifiedAt: number;
}

export interface BrainFeedFolderEntry extends EntryPosition {
  readonly kind: 'folder';
  readonly removed: false;
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
}

export interface BrainFeedAssetEntry extends EntryPosition {
  readonly kind: 'asset';
  readonly removed: false;
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly ext: string;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
  readonly file: BrainFeedAssetFile;
}

export interface BrainFeedSymlinkEntry extends EntryPosition {
  readonly kind: 'symlink';
  readonly removed: false;
  readonly name: string;
  readonly parentFolderId: string | null;
  readonly target: string;
  readonly targetKind: SymlinkTargetKind;
  readonly deletedAt: number | null;
  readonly updatedAt: number;
}

export type BrainFeedEntry =
  | BrainFeedRemovedEntry
  | BrainFeedDocEntry
  | BrainFeedFolderEntry
  | BrainFeedAssetEntry
  | BrainFeedSymlinkEntry;

interface PullPage {
  readonly feedId: string;
  readonly head: number;
  readonly backfillComplete: boolean;
  readonly entries: readonly BrainFeedEntry[];
  readonly more: boolean;
}

export type BrainFeedPullResult =
  | (PullPage & { readonly verdict: 'ok'; readonly bodyBytes: number })
  | (PullPage & { readonly verdict: 'resync'; readonly resyncReason: BrainFeedResyncReason });

function positiveWhole(value: unknown, field: string, ceiling: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`pullFeed ${field} must be a positive whole number when set`);
  return Math.min(value, ceiling);
}

function nonNegativeWhole(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`pullFeed ${field} must be a whole number of at least 0`);
  return value;
}

export function parseBrainFeedPullRequest(input: unknown): ParsedBrainFeedPullRequest {
  if (typeof input !== 'object' || input === null)
    throw new TypeError('pullFeed takes one request object');
  const value = input as Record<string, unknown>;
  const { consumer, role, feedId } = value;
  if (
    typeof consumer !== 'string' ||
    consumer.length === 0 ||
    consumer.length > CONSUMER_NAME_MAX_LENGTH
  )
    throw new TypeError(
      `pullFeed consumer must be a name of 1 to ${CONSUMER_NAME_MAX_LENGTH} characters`,
    );
  if (typeof role !== 'string' || !CONSUMER_ROLE_PATTERN.test(role))
    throw new TypeError('pullFeed role must be a lowercase role name such as search');
  if (
    feedId !== undefined &&
    (typeof feedId !== 'string' || feedId.length === 0 || feedId.length > FEED_ID_MAX_LENGTH)
  )
    throw new TypeError(
      `pullFeed feedId must be a feed id of 1 to ${FEED_ID_MAX_LENGTH} characters`,
    );
  return {
    consumer,
    role,
    gen: nonNegativeWhole(value.gen, 'gen'),
    after: nonNegativeWhole(value.after, 'after'),
    limit: positiveWhole(
      value.limit,
      'limit',
      BRAIN_FEED_PULL_LIMIT_CEILING,
      BRAIN_FEED_PULL_LIMIT,
    ),
    maxBytes: positiveWhole(
      value.maxBytes,
      'maxBytes',
      BRAIN_FEED_PULL_MAX_BYTES_CEILING,
      BRAIN_FEED_PULL_MAX_BYTES,
    ),
    ...(feedId === undefined ? {} : { feedId }),
  } satisfies Omit<
    ParsedBrainFeedPullRequest,
    typeof parsedFeedRequest
  > as ParsedBrainFeedPullRequest;
}

function expireConsumers(tx: BrainTransaction, now: number): void {
  tx.query(
    `DELETE FROM brain_feed_consumers WHERE last_pull_at < ? AND NOT EXISTS (
       SELECT 1 FROM brain_feed_subscriptions s
       WHERE s.name = brain_feed_consumers.name AND s.gen = brain_feed_consumers.gen
     )`,
    [now - BRAIN_FEED_CONSUMER_TTL_MS],
  );
}

export function readBrainFeedPullableSince(
  tx: BrainTransaction,
  request: ParsedBrainFeedPullRequest,
  now: number,
): number {
  if (request.after === 0) return now;
  const previous = tx.query<{ last_pull_at: number }>(
    'SELECT last_pull_at FROM brain_feed_consumers WHERE name = ?',
    [request.consumer],
  ).rows[0];
  return previous === undefined ? 0 : Number(previous.last_pull_at);
}

export const LAST_PRUNABLE_TOMBSTONE_SQL =
  'SELECT MAX(feed_pos) AS pos FROM brain_feed WHERE feed_pos > ? AND feed_pos <= ? AND deleted = 1';

export const PRUNE_TOMBSTONES_SQL =
  'DELETE FROM brain_feed WHERE feed_pos > ? AND feed_pos <= ? AND deleted = 1';

function pruneTombstones(
  tx: BrainTransaction,
  state: { readonly headPos: number; readonly pruneFloor: number },
): void {
  const lowest = tx.query<{ acked_pos: number }>(
    'SELECT acked_pos FROM brain_feed_consumers ORDER BY acked_pos LIMIT 1',
  ).rows[0];
  if (lowest === undefined) return;
  const target = Math.min(Number(lowest.acked_pos), state.headPos);
  if (target <= state.pruneFloor) return;
  const pruned = tx.query<{ pos: number | null }>(LAST_PRUNABLE_TOMBSTONE_SQL, [
    state.pruneFloor,
    target,
  ]).rows[0]?.pos;
  if (pruned === null || pruned === undefined) return;
  tx.query(PRUNE_TOMBSTONES_SQL, [state.pruneFloor, pruned]);
  tx.query('UPDATE brain_feed_state SET prune_floor = ? WHERE id = 1', [Number(pruned)]);
}

interface RegisteredConsumer {
  readonly gen: number;
  readonly acked_pos: number;
}

interface PageRow {
  kind: BrainFeedKind;
  entity_id: string;
  feed_pos: number;
  stamped_at: number;
  deleted: number;
  d_name: string | null;
  d_parent: string | null;
  d_deleted_at: number | null;
  d_updated_at: number | null;
  d_epoch: string | null;
  d_head_seq: number | null;
  d_content_modified_at: number | null;
  m_epoch: string | null;
  m_seq: number | null;
  m_total_bytes: number | null;
  f_name: string | null;
  f_parent: string | null;
  f_deleted_at: number | null;
  f_updated_at: number | null;
  a_name: string | null;
  a_parent: string | null;
  a_ext: string | null;
  a_deleted_at: number | null;
  a_updated_at: number | null;
  a_sha256: string | null;
  a_digest_kind: AssetDigestKind | null;
  a_part_size: number | null;
  a_stored_key: string | null;
  a_byte_length: number | null;
  a_content_type: string | null;
  a_executable: number | null;
  a_scan_verdict: StoredAssetScanVerdict | null;
  a_content_modified_at: number | null;
  l_name: string | null;
  l_parent: string | null;
  l_target: string | null;
  l_target_kind: SymlinkTargetKind | null;
  l_deleted_at: number | null;
  l_updated_at: number | null;
}

const PAGE_SQL = `SELECT f.kind, f.entity_id, f.feed_pos, f.stamped_at, f.deleted,
    d.name AS d_name, d.parent_folder_id AS d_parent,
    d.deleted_at AS d_deleted_at, d.updated_at AS d_updated_at,
    d.current_epoch AS d_epoch, s.head_seq AS d_head_seq,
    d.content_modified_at AS d_content_modified_at,
    m.epoch AS m_epoch, m.seq AS m_seq, m.total_bytes AS m_total_bytes,
    fo.name AS f_name, fo.parent_folder_id AS f_parent, fo.deleted_at AS f_deleted_at,
    fo.updated_at AS f_updated_at,
    a.name AS a_name, a.parent_folder_id AS a_parent, a.ext AS a_ext, a.deleted_at AS a_deleted_at,
    a.updated_at AS a_updated_at, a.sha256 AS a_sha256, a.digest_kind AS a_digest_kind,
    a.part_size AS a_part_size, a.stored_key AS a_stored_key, a.byte_length AS a_byte_length,
    a.content_type AS a_content_type, a.executable AS a_executable,
    a.scan_verdict AS a_scan_verdict, a.content_modified_at AS a_content_modified_at,
    l.name AS l_name, l.parent_folder_id AS l_parent, l.target AS l_target,
    l.target_kind AS l_target_kind, l.deleted_at AS l_deleted_at, l.updated_at AS l_updated_at
  FROM brain_feed f
  LEFT JOIN docs d ON f.kind = 'doc' AND d.doc_id = f.entity_id
  LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
  LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id
  LEFT JOIN folders fo ON f.kind = 'folder' AND fo.folder_id = f.entity_id
  LEFT JOIN assets a ON f.kind = 'asset' AND a.asset_id = f.entity_id
  LEFT JOIN symlinks l ON f.kind = 'symlink' AND l.symlink_id = f.entity_id
  WHERE f.feed_pos > ?
  ORDER BY f.feed_pos
  LIMIT ?`;

function present<T>(row: PageRow, column: string, value: T | null): T {
  if (value === null)
    throw new Error(
      `brain feed ${row.kind} ${row.entity_id} has no ${column} although the column is NOT NULL`,
    );
  return value;
}

function nullableNumber(value: number | null): number | null {
  return value == null ? null : Number(value);
}

function mirrorChunks(tx: BrainTransaction, docId: string): BrainFeedMirrorChunk[] {
  return tx
    .query<{ chunk_index: number; md_text: string; overlap: string }>(
      'SELECT chunk_index, md_text, overlap FROM doc_md_chunks WHERE doc_id = ? ORDER BY chunk_index',
      [docId],
    )
    .rows.map((row) => ({
      index: Number(row.chunk_index),
      mdText: row.md_text,
      overlap: row.overlap,
    }));
}

function liveEntry(tx: BrainTransaction, row: PageRow): BrainFeedEntry {
  const position = {
    id: row.entity_id,
    pos: Number(row.feed_pos),
    stampedAt: Number(row.stamped_at),
  };
  if (row.deleted === 1) return { ...position, kind: row.kind, removed: true };
  switch (row.kind) {
    case 'doc':
      if (row.d_name === null) return { ...position, kind: row.kind, removed: true };
      return {
        ...position,
        kind: 'doc',
        removed: false,
        name: row.d_name,
        parentFolderId: row.d_parent,
        deletedAt: nullableNumber(row.d_deleted_at),
        updatedAt: Number(row.d_updated_at),
        currentEpoch: present(row, 'current_epoch', row.d_epoch),
        logHead: {
          epoch: present(row, 'current_epoch', row.d_epoch),
          seq: row.d_head_seq == null ? EMPTY_LOG_HEAD : Number(row.d_head_seq),
        },
        mirror:
          row.m_epoch === null || row.m_seq === null || row.m_epoch !== row.d_epoch
            ? null
            : {
                epoch: row.m_epoch,
                seq: Number(row.m_seq),
                totalBytes: Number(row.m_total_bytes ?? 0),
                chunks: mirrorChunks(tx, row.entity_id),
              },
        stored: {
          contentModifiedAt: Number(present(row, 'content_modified_at', row.d_content_modified_at)),
          logSeq: nullableNumber(row.d_head_seq),
          mirror:
            row.m_epoch === null || row.m_seq === null
              ? null
              : {
                  epoch: row.m_epoch,
                  seq: Number(row.m_seq),
                  totalBytes: Number(row.m_total_bytes ?? 0),
                },
        },
      };
    case 'folder':
      if (row.f_name === null) return { ...position, kind: row.kind, removed: true };
      return {
        ...position,
        kind: 'folder',
        removed: false,
        name: row.f_name,
        parentFolderId: row.f_parent,
        deletedAt: nullableNumber(row.f_deleted_at),
        updatedAt: Number(row.f_updated_at),
      };
    case 'asset':
      if (row.a_name === null) return { ...position, kind: row.kind, removed: true };
      return {
        ...position,
        kind: 'asset',
        removed: false,
        name: row.a_name,
        parentFolderId: row.a_parent,
        ext: present(row, 'ext', row.a_ext),
        deletedAt: nullableNumber(row.a_deleted_at),
        updatedAt: Number(row.a_updated_at),
        file: {
          sha256: present(row, 'sha256', row.a_sha256),
          digestKind: present(row, 'digest_kind', row.a_digest_kind),
          partSize: nullableNumber(row.a_part_size),
          storedKey: present(row, 'stored_key', row.a_stored_key),
          byteLength: Number(present(row, 'byte_length', row.a_byte_length)),
          contentType: present(row, 'content_type', row.a_content_type),
          executable: Number(present(row, 'executable', row.a_executable)) === 1,
          scanVerdict: present(row, 'scan_verdict', row.a_scan_verdict),
          contentModifiedAt: Number(present(row, 'content_modified_at', row.a_content_modified_at)),
        },
      };
    case 'symlink':
      if (row.l_name === null) return { ...position, kind: row.kind, removed: true };
      return {
        ...position,
        kind: 'symlink',
        removed: false,
        name: row.l_name,
        parentFolderId: row.l_parent,
        target: present(row, 'target', row.l_target),
        targetKind: present(row, 'target_kind', row.l_target_kind),
        deletedAt: nullableNumber(row.l_deleted_at),
        updatedAt: Number(row.l_updated_at),
      };
    default:
      throw new Error(`Unsupported brain feed kind: ${row.kind satisfies never}`);
  }
}

function bodyBytes(row: PageRow): number {
  if (row.kind !== 'doc' || row.deleted === 1 || row.m_epoch === null) return 0;
  if (row.m_epoch !== row.d_epoch) return 0;
  return Number(row.m_total_bytes ?? 0);
}

function resyncVerdict(
  request: { readonly after: number; readonly gen: number; readonly feedId?: string },
  state: { readonly feedId: string; readonly headPos: number; readonly pruneFloor: number },
  registered: RegisteredConsumer | undefined,
  subscribed: boolean,
): BrainFeedResyncReason | undefined {
  if (registered !== undefined && Number(registered.gen) !== request.gen) return 'unregistered';
  if (registered === undefined && !subscribed) return 'unregistered';
  if (request.feedId !== state.feedId) return 'feed-changed';
  if (state.headPos < request.after) return 'head-behind';
  if (
    request.after < state.pruneFloor &&
    (registered === undefined || request.after < Number(registered.acked_pos))
  )
    return 'below-prune-floor';
  return undefined;
}

export function pullBrainFeed(
  tx: BrainTransaction,
  request: ParsedBrainFeedPullRequest,
  now: number,
): BrainFeedPullResult {
  const { limit, maxBytes } = request;
  const state = readBrainFeedState(tx);
  const empty = {
    feedId: state?.feedId ?? '',
    head: state?.headPos ?? 0,
    backfillComplete: false,
    entries: [],
    more: false,
  };
  if (!state?.enabled) return { ...empty, verdict: 'resync', resyncReason: 'feed-disabled' };
  if (state.suspended) return { ...empty, verdict: 'resync', resyncReason: 'feed-suspended' };
  expireConsumers(tx, now);
  if (request.after === 0) {
    tx.query(
      `INSERT INTO brain_feed_consumers (name, role, gen, acked_pos, last_pull_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(name) DO UPDATE SET
         role = excluded.role, gen = excluded.gen, acked_pos = 0, last_pull_at = excluded.last_pull_at`,
      [request.consumer, request.role, request.gen, now],
    );
  } else {
    const registered = tx.query<RegisteredConsumer>(
      'SELECT gen, acked_pos FROM brain_feed_consumers WHERE name = ?',
      [request.consumer],
    ).rows[0];
    const subscribed =
      tx.query('SELECT 1 FROM brain_feed_subscriptions WHERE name = ? AND gen = ?', [
        request.consumer,
        request.gen,
      ]).rows.length > 0;
    const reason = resyncVerdict(request, state, registered, subscribed);
    if (reason !== undefined)
      return {
        ...empty,
        backfillComplete: state.backfillComplete,
        verdict: 'resync',
        resyncReason: reason,
      };
    tx.query(
      `INSERT INTO brain_feed_consumers (name, role, gen, acked_pos, last_pull_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET acked_pos = excluded.acked_pos, last_pull_at = excluded.last_pull_at`,
      [request.consumer, request.role, request.gen, request.after, now],
    );
  }
  pruneTombstones(tx, state);
  const rows = tx.query<PageRow>(PAGE_SQL, [request.after, limit + 1]).rows;
  const entries: BrainFeedEntry[] = [];
  let bytes = 0;
  let stoppedByBudget = false;
  for (const row of rows.slice(0, limit)) {
    const size = bodyBytes(row);
    if (entries.length > 0 && bytes + size > maxBytes) {
      stoppedByBudget = true;
      break;
    }
    bytes += size;
    entries.push(liveEntry(tx, row));
  }
  return {
    verdict: 'ok',
    feedId: state.feedId,
    head: state.headPos,
    backfillComplete: state.backfillComplete,
    entries,
    more: stoppedByBudget || rows.length > limit,
    bodyBytes: bytes,
  };
}

export interface BrainFeedSize {
  readonly headPos: number;
  readonly pruneFloor: number;
  readonly rows: number;
  readonly tombstones: number;
  readonly consumers: number;
}

export function readBrainFeedSize(tx: BrainTransaction): BrainFeedSize | undefined {
  const state = readBrainFeedState(tx);
  if (!state?.enabled) return undefined;
  const counts = tx.query<{ rows: number; tombstones: number; consumers: number }>(
    `SELECT COUNT(*) AS rows, COALESCE(SUM(deleted), 0) AS tombstones,
            (SELECT COUNT(*) FROM brain_feed_consumers) AS consumers
       FROM brain_feed`,
  ).rows[0];
  return {
    headPos: state.headPos,
    pruneFloor: state.pruneFloor,
    rows: Number(counts?.rows ?? 0),
    tombstones: Number(counts?.tombstones ?? 0),
    consumers: Number(counts?.consumers ?? 0),
  };
}
