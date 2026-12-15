import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  CappedStoredHeads,
  DocId,
  MirroredHeadResult,
  StoredHeadEntry,
  StoredHeadStat,
  StoredHeadsCap,
  StoredHeadsMentionOptions,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  getLogger,
  isSystemDoc,
  mentionMatcher,
  parseDocId,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { dbErrorFields, redactDbError } from '../db/error-fields.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import type { BrainDb } from '../db/open.ts';
import { storedLogHeadSql } from '../doclog/log-state.ts';
import { readRecentlyWrittenDocIds } from '../doclog/recent-writes.ts';
import { searchAdmitted } from '../search-projection.ts';
import type { DocLineageResolver } from './capture.ts';
import { deriveStoredHead } from './head-mirror.ts';
import { STALE_HEAD_MIRRORS_SQL, yieldToEventLoop } from './head-mirror-sweep.ts';
import {
  readMarkdownHead,
  StoredMarkdownManifestError,
  StoredPayloadIntegrityError,
} from './payloads.ts';
import { RebuildRefusedError } from './rebuild-guard.ts';

const log = getLogger('sqlite-storage:head-mirror-read');

const READ_STORED_HEADS_SPAN_NAME = 'persistence.cloud.readStoredHeads';

export interface DocNameResolver {
  readonly brainId: string;
  pathForId(id: DocId): DocumentPath | undefined;
}

export interface StoredHeadsReaderOptions {
  readonly db: BrainDb;
  readonly registry: DocNameResolver;
  readonly replayLagging?: LaggingHeadSource;
  readonly mentionByteBudget?: number;
}

export type LaggingHeadSource = 'pending-search' | 'stale-mirror';

export function headStampKey(epoch: string, seq: number): string {
  return `${epoch}:${seq}`;
}

const LIVE_HEADS_SQL =
  'SELECT m.doc_id FROM doc_md_heads m JOIN docs d ON d.doc_id=m.doc_id WHERE d.brain_id=? AND d.deleted_at IS NULL';

const CHUNK_MENTIONS_ANY_PATTERN_SQL = `EXISTS (
  SELECT 1 FROM doc_md_chunks c, json_each(?) p
   WHERE c.doc_id = m.doc_id
     AND (c.md_text LIKE p.value ESCAPE '\\' OR c.overlap LIKE p.value ESCAPE '\\'))`;

const LIVE_HEADS_MENTIONING_SQL = `${LIVE_HEADS_SQL} AND ${CHUNK_MENTIONS_ANY_PATTERN_SQL}`;

const PENDING_HEADS_SQL = `SELECT j.doc_id, d.current_epoch AS epoch,
    ${storedLogHeadSql('j.doc_id', 'd.current_epoch')} AS seq,
    m.epoch AS mirror_epoch, m.seq AS mirror_seq
  FROM search_jobs j
  JOIN docs d ON d.doc_id = j.doc_id
  LEFT JOIN doc_md_heads m ON m.doc_id = j.doc_id
  WHERE d.brain_id = ? AND d.deleted_at IS NULL`;

interface LaggingDoc {
  readonly docId: string;
  readonly name: DocumentPath | undefined;
  readonly epoch: string;
  readonly seq: number;
}

interface PendingHead extends LaggingDoc {
  readonly name: DocumentPath;
}

function* pendingSearchHeads(
  tx: BrainTransaction,
  registry: DocNameResolver,
): Generator<LaggingDoc> {
  const rows = tx.query<{
    doc_id: string;
    epoch: string;
    seq: number | null;
    mirror_epoch: string | null;
    mirror_seq: number | null;
  }>(PENDING_HEADS_SQL, [registry.brainId]).rows;
  for (const row of rows) {
    if (row.seq === null) continue;
    if (row.mirror_epoch === row.epoch && (row.mirror_seq ?? 0) >= row.seq) continue;
    if (!searchAdmitted(tx, row.doc_id, row.epoch)) continue;
    const name = registry.pathForId(parseDocId(row.doc_id));
    yield { docId: row.doc_id, name, epoch: row.epoch, seq: row.seq };
  }
}

const LAGGING_HEADS: Record<
  LaggingHeadSource,
  (tx: BrainTransaction, registry: DocNameResolver) => Generator<LaggingDoc>
> = {
  'pending-search': pendingSearchHeads,
  'stale-mirror': staleHeadMirrors,
};

type UnreplayableOutcome = 'served-mirror' | 'omitted' | 'mirror-read-failed';

const UNREPLAYABLE_REPORTS = {
  'served-mirror': {
    once: true,
    message:
      'a stored-heads read could not replay a page whose mirror lags its log, so it serves the last mirrored head',
  },
  omitted: {
    once: true,
    message:
      'a stored-heads read could not replay a page whose mirror lags its log and has no mirrored head, so the read leaves the page out',
  },
  'mirror-read-failed': {
    once: false,
    message:
      'a stored-heads read could not replay a page whose mirror lags its log, and reading its last mirrored head failed too',
  },
} as const satisfies Record<UnreplayableOutcome, { once: boolean; message: string }>;

export type UnreplayableReports = Map<string, string>;

function reportUnreplayable(
  reported: UnreplayableReports,
  head: PendingHead,
  error: unknown,
  outcome: UnreplayableOutcome,
  fallbackError?: unknown,
): void {
  const { once, message } = UNREPLAYABLE_REPORTS[outcome];
  const stamp = headStampKey(head.epoch, head.seq);
  if (once) {
    if (reported.get(head.docId) === stamp) return;
    reported.set(head.docId, stamp);
  }
  log.warn(
    {
      docId: head.docId,
      epoch: head.epoch,
      seq: head.seq,
      outcome,
      err: dbErrorFields(error),
      ...(fallbackError === undefined ? {} : { mirrorErr: dbErrorFields(fallbackError) }),
    },
    message,
  );
}

type LaggingRead =
  | { readonly outcome: 'replayed' | 'served-mirror'; readonly head: StoredHeadEntry }
  | { readonly outcome: 'omitted' };

export async function readLaggingHead(
  db: BrainDb,
  head: PendingHead,
  reported: UnreplayableReports,
): Promise<LaggingRead> {
  try {
    const { mdText } = await deriveStoredHead(
      db,
      parseDocId(head.docId),
      head.epoch,
      head.seq,
      'lagging-head-read',
    );
    return {
      outcome: 'replayed',
      head: { name: head.name, content: mdText, changeKey: headStampKey(head.epoch, head.seq) },
    };
  } catch (error) {
    if (!(error instanceof StoredPayloadIntegrityError) && !(error instanceof RebuildRefusedError))
      throw redactDbError(error);
    let mirror: ReturnType<typeof readMarkdownHead>;
    try {
      mirror = await db.transaction((tx) => readMarkdownHead(tx, head.docId), {
        mode: 'deferred',
      });
    } catch (fallbackError) {
      reportUnreplayable(reported, head, error, 'mirror-read-failed', fallbackError);
      if (fallbackError instanceof StoredMarkdownManifestError) throw fallbackError;
      throw redactDbError(fallbackError);
    }
    if (mirror === undefined) {
      reportUnreplayable(reported, head, error, 'omitted');
      return { outcome: 'omitted' };
    }
    reportUnreplayable(reported, head, error, 'served-mirror');
    return {
      outcome: 'served-mirror',
      head: {
        name: head.name,
        content: mirror.mdText,
        changeKey: headStampKey(mirror.epoch, mirror.seq),
      },
    };
  }
}

function* staleHeadMirrors(tx: BrainTransaction, registry: DocNameResolver): Generator<LaggingDoc> {
  const rows = tx.query<{ doc_id: string; epoch: string; head_seq: number }>(
    STALE_HEAD_MIRRORS_SQL,
    [registry.brainId],
  ).rows;
  for (const row of rows) {
    const name = registry.pathForId(parseDocId(row.doc_id));
    if (name !== undefined && isSystemDoc(name)) continue;
    yield { docId: row.doc_id, name, epoch: row.epoch, seq: row.head_seq };
  }
}

export const LIKE_PATTERN_MAX_BYTES = 50;

const utf8 = new TextEncoder();

function containingPattern(needle: string): string {
  return `%${needle.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function likePatternContaining(needle: string): string {
  const chars = Array.from(needle);
  let pattern = containingPattern(needle);
  while (chars.length > 1 && utf8.encode(pattern).length > LIKE_PATTERN_MAX_BYTES) {
    chars.pop();
    pattern = containingPattern(chars.join(''));
  }
  return pattern;
}

export function createMirroredHeadsMentioningReader(options: {
  readonly db: BrainDb;
  readonly registry: DocNameResolver;
}): (needles: readonly string[]) => Promise<ReadonlyMap<DocumentPath, boolean>> {
  const { db, registry } = options;
  return async (needles) => {
    const patterns = JSON.stringify(needles.map(likePatternContaining));
    const rows = (
      await db.query<{ doc_id: string; hit: number }>(
        `SELECT m.doc_id, ${CHUNK_MENTIONS_ANY_PATTERN_SQL} AS hit
           FROM doc_md_heads m JOIN docs d ON d.doc_id = m.doc_id
          WHERE d.brain_id = ? AND d.deleted_at IS NULL`,
        [patterns, registry.brainId],
      )
    ).rows;
    const hits = new Map<DocumentPath, boolean>();
    for (const row of rows) {
      const name = registry.pathForId(parseDocId(row.doc_id));
      if (name !== undefined) hits.set(name, row.hit === 1);
    }
    const pending = (
      await db.query<{
        doc_id: string;
        seq: number | null;
        mirror_epoch: string | null;
        epoch: string;
        mirror_seq: number | null;
      }>(PENDING_HEADS_SQL, [registry.brainId])
    ).rows;
    for (const row of pending) {
      if (row.seq === null) continue;
      if (row.mirror_epoch === row.epoch && (row.mirror_seq ?? 0) >= row.seq) continue;
      const name = registry.pathForId(parseDocId(row.doc_id));
      if (name !== undefined) hits.set(name, true);
    }
    return hits;
  };
}

export interface StoredHeadsReader {
  (): Promise<readonly StoredHeadEntry[]>;
  mentioning(
    needles: readonly string[],
    options: StoredHeadsMentionOptions,
  ): Promise<CappedStoredHeads>;
  capped(cap: StoredHeadsCap): Promise<CappedStoredHeads>;
}

interface StoredHeadsQuery {
  readonly needles?: readonly string[];
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

const NO_HEADS: CappedStoredHeads = { truncated: false, heads: [] };

function finiteLimit(limit: number): number | undefined {
  return Number.isFinite(limit) ? limit : undefined;
}

export function queryLiveHeads(
  tx: BrainTransaction,
  brainId: string,
  needles: readonly string[] | undefined,
  rowLimit: number | undefined,
): readonly { doc_id: string }[] {
  const limitSql = rowLimit === undefined ? '' : ' LIMIT ?';
  const limitParams = rowLimit === undefined ? [] : [rowLimit];
  if (needles === undefined)
    return tx.query<{ doc_id: string }>(`${LIVE_HEADS_SQL}${limitSql}`, [brainId, ...limitParams])
      .rows;
  const ids = new Set<string>();
  for (const patterns of jsonArrayBatches(new Set(needles.map(likePatternContaining)))) {
    const { rows } = tx.query<{ doc_id: string }>(`${LIVE_HEADS_MENTIONING_SQL}${limitSql}`, [
      brainId,
      patterns,
      ...limitParams,
    ]);
    for (const row of rows) ids.add(row.doc_id);
  }
  return [...ids].map((doc_id) => ({ doc_id }));
}

const REPLAY_YIELD_INTERVAL = 256;

const MENTION_READ_BATCH = 64;

function summedBytes(tx: BrainTransaction, sql: string, docIds: Iterable<string>): number {
  let bytes = 0;
  for (const ids of jsonArrayBatches(docIds))
    bytes += Number(tx.query<{ bytes: number | null }>(sql, [ids]).rows[0]?.bytes ?? 0);
  return bytes;
}

export function mirroredBytes(tx: BrainTransaction, docIds: Iterable<string>): number {
  return summedBytes(
    tx,
    'SELECT sum(total_bytes) AS bytes FROM doc_md_heads WHERE doc_id IN (SELECT value FROM json_each(?))',
    docIds,
  );
}

export function replayedBytes(tx: BrainTransaction, docIds: Iterable<string>): number {
  return summedBytes(
    tx,
    `SELECT sum(max(coalesce(m.total_bytes, 0), coalesce(s.live_bytes, 0))) AS bytes
       FROM docs d
       LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
       LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id
      WHERE d.doc_id IN (SELECT value FROM json_each(?))`,
    docIds,
  );
}

async function throwIfAbortedAfterYield(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return;
  await yieldToEventLoop();
  signal.throwIfAborted();
}

export function createStoredHeadsReader(options: StoredHeadsReaderOptions): StoredHeadsReader {
  const { db, registry, replayLagging, mentionByteBudget } = options;
  const lagging = replayLagging && LAGGING_HEADS[replayLagging];
  const reportedUnreplayable: UnreplayableReports = new Map();

  const read = ({ needles, limit, signal }: StoredHeadsQuery) =>
    withSpan(
      READ_STORED_HEADS_SPAN_NAME,
      { attributes: { profile: 'cloud', 'doc.filtered': needles !== undefined } },
      async (span): Promise<CappedStoredHeads> => {
        const scan = await db.transaction(
          (tx) => {
            const pending: PendingHead[] = [];
            const laggingIds = new Set<string>();
            const dropped = new Set<string>();
            for (const head of lagging?.(tx, registry) ?? []) {
              laggingIds.add(head.docId);
              if (head.name === undefined) dropped.add(head.docId);
              else pending.push({ ...head, name: head.name });
            }
            const replaying = new Set(pending.map((head) => head.docId));
            const live = queryLiveHeads(
              tx,
              registry.brainId,
              needles,
              limit === undefined ? undefined : limit + 1 + laggingIds.size,
            ).filter((row) => !laggingIds.has(row.doc_id));
            if (limit !== undefined && live.length > limit) return { truncated: true } as const;
            const budget = needles === undefined ? undefined : mentionByteBudget;
            const liveBytes =
              budget === undefined
                ? 0
                : mirroredBytes(
                    tx,
                    live.map((row) => row.doc_id),
                  );
            if (budget !== undefined && liveBytes > budget) return { truncated: true } as const;
            if (limit !== undefined && live.length + pending.length > limit)
              return { truncated: true, unindexedCounted: true } as const;
            if (budget !== undefined && liveBytes + replayedBytes(tx, replaying) > budget)
              return { truncated: true, unindexedCounted: true } as const;
            const heads: StoredHeadEntry[] = [];
            const batched: { readonly docId: string; readonly name: DocumentPath }[] = [];
            for (const row of live) {
              const name = registry.pathForId(parseDocId(row.doc_id));
              if (name === undefined) {
                dropped.add(row.doc_id);
                continue;
              }
              if (budget !== undefined) {
                batched.push({ docId: row.doc_id, name });
                continue;
              }
              const head = readMarkdownHead(tx, row.doc_id);
              if (!head) throw new Error('Stored markdown head disappeared during read');
              heads.push({
                name,
                content: head.mdText,
                changeKey: headStampKey(head.epoch, head.seq),
              });
            }
            return { truncated: false, heads, batched, dropped: dropped.size, pending } as const;
          },
          { mode: 'deferred' },
        );
        if (scan.truncated) {
          span.setAttributes({ 'doc.truncated': true, 'doc.replayed': 0, 'doc.count': 0 });
          return scan.unindexedCounted
            ? { truncated: true, unindexedCounted: true }
            : { truncated: true };
        }
        const { heads, batched, dropped, pending } = scan;
        for (let start = 0; start < batched.length; start += MENTION_READ_BATCH) {
          signal?.throwIfAborted();
          const batch = batched.slice(start, start + MENTION_READ_BATCH);
          heads.push(
            ...(await db.transaction(
              (tx) =>
                batch.flatMap(({ docId, name }) => {
                  const head = readMarkdownHead(tx, docId);
                  return head === undefined
                    ? []
                    : [
                        {
                          name,
                          content: head.mdText,
                          changeKey: headStampKey(head.epoch, head.seq),
                        },
                      ];
                }),
              { mode: 'deferred' },
            )),
          );
        }
        const mentions = needles === undefined ? undefined : mentionMatcher(needles);
        const outcomes: Record<LaggingRead['outcome'], number> = {
          replayed: 0,
          'served-mirror': 0,
          omitted: 0,
        };
        for (const [index, head] of pending.entries()) {
          if (index % REPLAY_YIELD_INTERVAL === 0) await throwIfAbortedAfterYield(signal);
          else signal?.throwIfAborted();
          const read = await readLaggingHead(db, head, reportedUnreplayable);
          outcomes[read.outcome]++;
          if (read.outcome === 'omitted') continue;
          if (mentions !== undefined && !mentions(read.head.content)) continue;
          heads.push(read.head);
        }
        const unreplayable = pending.length - outcomes.replayed;
        span.setAttribute('doc.truncated', false);
        span.setAttribute('doc.replayed', outcomes.replayed);
        if (unreplayable > 0) span.setAttribute('doc.unreplayable', unreplayable);
        span.setAttribute('doc.count', heads.length);
        if (dropped > 0) {
          span.setAttribute('doc.dropped', dropped);
          log.warn(
            { dropped, served: heads.length, brainId: registry.brainId },
            'corpus read dropped pages the registry replica cannot name',
          );
        }
        return { heads, truncated: false };
      },
    );

  const bounded = async (query: StoredHeadsQuery): Promise<CappedStoredHeads> => {
    const result = await read(query);
    query.signal?.throwIfAborted();
    return result;
  };

  const unbounded = async () => {
    const result = await read({});
    if (result.truncated) throw new Error('A stored heads read without a limit was truncated');
    return result.heads;
  };

  return Object.assign(unbounded, {
    mentioning: async (needles: readonly string[], { limit, signal }: StoredHeadsMentionOptions) =>
      needles.length === 0 ? NO_HEADS : bounded({ needles, limit: finiteLimit(limit), signal }),
    capped: ({ limit }: StoredHeadsCap) => bounded({ limit: finiteLimit(limit) }),
  });
}

const NOT_MIRRORED: MirroredHeadResult = { ok: false, reason: 'not-mirrored' };

export function createMirroredHeadReader(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
}): (name: DocumentPath) => Promise<MirroredHeadResult> {
  const { db, registry } = options;
  return async (name) => {
    const lineage = registry.lookupForLoad(name);
    if (!lineage) return NOT_MIRRORED;
    const head = await db.transaction((tx) => readMarkdownHead(tx, lineage.id), {
      mode: 'deferred',
    });
    if (!head) return NOT_MIRRORED;
    return { ok: true, content: head.mdText, version: { epoch: head.epoch, seq: head.seq } };
  };
}

const STAT_BATCH_SIZE = 1_000;

const STAT_SQL = `SELECT w.key AS position,
    h.total_bytes AS size,
    coalesce(${storedLogHeadSql('w.doc_id', 'w.epoch')}, h.seq, 0) AS version_seq,
    h.page_title AS title,
    h.page_icon AS icon,
    h.epoch AS mirror_epoch,
    h.seq AS mirror_seq,
    (SELECT content_modified_at FROM docs WHERE doc_id = w.doc_id) AS modified_at
  FROM (SELECT key, value ->> 0 AS doc_id, value ->> 1 AS epoch FROM json_each(?)) w
  LEFT JOIN doc_md_heads h ON h.doc_id = w.doc_id`;

interface StatTarget {
  readonly name: DocumentPath;
  readonly id: DocId;
  readonly epoch: string;
}

export function createStoredHeadStatReader(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
}): (names: readonly DocumentPath[]) => Promise<ReadonlyMap<DocumentPath, StoredHeadStat>> {
  const { db, registry } = options;
  return (names) =>
    db.transaction(
      (tx) => {
        const stats = new Map<DocumentPath, StoredHeadStat>();
        const targets: StatTarget[] = [];
        for (const name of names) {
          const lineage = registry.lookupForLoad(name);
          if (lineage) targets.push({ name, id: lineage.id, epoch: lineage.epoch });
        }
        for (let offset = 0; offset < targets.length; offset += STAT_BATCH_SIZE) {
          const batch = targets.slice(offset, offset + STAT_BATCH_SIZE);
          const rows = tx.query<{
            position: number;
            size: number | null;
            modified_at: number | null;
            version_seq: number | null;
            title: string | null;
            icon: string | null;
            mirror_epoch: string | null;
            mirror_seq: number | null;
          }>(STAT_SQL, [JSON.stringify(batch.map((target) => [target.id, target.epoch]))]).rows;
          for (const row of rows) {
            const target = batch[row.position];
            if (!target) continue;
            stats.set(target.name, {
              size: row.size ?? 0,
              modifiedAt: row.modified_at ?? 0,
              version: { epoch: target.epoch, seq: row.version_seq ?? 0 },
              ...(row.title === null ? {} : { title: row.title }),
              ...(row.icon === null ? {} : { icon: row.icon }),
              ...(row.mirror_epoch === target.epoch && row.mirror_seq === row.version_seq
                ? {}
                : { lagging: true }),
            });
          }
        }
        return stats;
      },
      { mode: 'deferred' },
    );
}

export function createRecentWritesReader(options: {
  readonly db: BrainDb;
  readonly registry: DocNameResolver;
}): (session: string, since: number) => Promise<readonly DocumentPath[]> {
  const { db, registry } = options;
  return (session, since) =>
    db.transaction(
      (tx) =>
        readRecentlyWrittenDocIds(tx, session, since).flatMap(
          (docId) => registry.pathForId(parseDocId(docId)) ?? [],
        ),
      { mode: 'deferred' },
    );
}
