import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  RenameCandidateReader,
  RenameCandidates,
  StoredHeadEntry,
} from '@inkeep/openknowledge-server/storage-runtime';
import { getLogger, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import type { BrainDb } from '../db/open.ts';
import { renameFenceNotReady } from '../link-tables/readiness.ts';
import { renameLookupKey } from '../link-tables/rename-keys.ts';
import { linkRewriteAdmitted, readHeadMirrorState } from '../search-projection.ts';
import type { DocLineageResolver } from './capture.ts';
import {
  type DocNameResolver,
  mirroredBytes,
  readLaggingHead,
  replayedBytes,
  type UnreplayableReports,
} from './head-mirror-read.ts';
import { STALE_HEAD_MIRRORS_SQL } from './head-mirror-sweep.ts';
import { readMarkdownHead, StoredMarkdownManifestError } from './payloads.ts';

const log = getLogger('sqlite-storage:rename-candidates');

const RENAME_CANDIDATE_READ_BATCH = 64;

interface Candidate {
  readonly docId: string;
  readonly name: DocumentPath;
}

interface LaggingCandidate extends Candidate {
  readonly epoch: string;
  readonly seq: number;
}

interface CandidatePlan {
  readonly referrers: readonly Candidate[];
  readonly referrerBytes: number | undefined;
  readonly queued: readonly Candidate[];
  readonly lagging: readonly LaggingCandidate[];
  readonly unindexedBytes: number | undefined;
}

const LAGGING_HEADS_SQL = `SELECT stale.doc_id, stale.epoch, stale.head_seq AS seq
  FROM (${STALE_HEAD_MIRRORS_SQL}) stale
  WHERE stale.head_seq > 0
  ORDER BY stale.doc_id`;

const LIVE_PAGE_SQL =
  'JOIN docs d ON d.doc_id = l.doc_id WHERE d.brain_id = ? AND d.deleted_at IS NULL';

const RENAME_KEY_REFERRERS_SQL = `SELECT DISTINCT l.doc_id
  FROM lg_dep k JOIN lg_doc l ON l.id = k.source_id ${LIVE_PAGE_SQL}
    AND k.key IN (SELECT value FROM json_each(?))`;

const UNINDEXED_HEADS_SQL = `SELECT l.doc_id
  FROM lg_doc l JOIN doc_md_heads m ON m.doc_id = l.doc_id ${LIVE_PAGE_SQL} AND l.indexed <> 1`;

const BACKFILL_RETRY_SQL = `SELECT r.doc_id FROM lg_backfill_retry r JOIN docs d ON d.doc_id = r.doc_id
  WHERE d.brain_id = ? AND d.deleted_at IS NULL`;

const QUEUED_SOURCES_SQL = `SELECT l.doc_id
  FROM link_resolve_queue q JOIN lg_doc l ON l.id = q.source_id ${LIVE_PAGE_SQL}`;

const HAS_RENAME_KEYS_SQL = `SELECT EXISTS (SELECT 1 FROM lg_doc l, json_each(l.deps) k
  WHERE l.doc_id = ? AND k.value LIKE 'r:%') AS linked`;

function docIds(tx: BrainTransaction, sql: string, params: readonly unknown[]): string[] {
  return tx.query<{ doc_id: string }>(sql, [...params]).rows.map((row) => row.doc_id);
}

function linkingDocIds(
  tx: BrainTransaction,
  registry: DocNameResolver & DocLineageResolver,
  query: Parameters<RenameCandidateReader>[0],
): Set<string> {
  const ids = new Set<string>();
  for (const batch of jsonArrayBatches(query.keys.map(renameLookupKey)))
    for (const id of docIds(tx, RENAME_KEY_REFERRERS_SQL, [registry.brainId, batch])) ids.add(id);
  for (const id of docIds(tx, UNINDEXED_HEADS_SQL, [registry.brainId])) ids.add(id);
  for (const id of docIds(tx, BACKFILL_RETRY_SQL, [registry.brainId])) ids.add(id);
  for (const name of query.movedDocs) {
    const lineage = registry.lookupForLoad(name);
    if (lineage === undefined || ids.has(lineage.id)) continue;
    if (tx.query<{ linked: number }>(HAS_RENAME_KEYS_SQL, [lineage.id]).rows[0]?.linked)
      ids.add(lineage.id);
  }
  return ids;
}

function planCandidates(
  tx: BrainTransaction,
  registry: DocNameResolver & DocLineageResolver,
  query: Parameters<RenameCandidateReader>[0],
): CandidatePlan {
  const linking = linkingDocIds(tx, registry, query);
  const queuedIds = new Set(
    docIds(tx, QUEUED_SOURCES_SQL, [registry.brainId]).filter((id) => !linking.has(id)),
  );
  let unnamed = 0;
  const lagging: LaggingCandidate[] = [];
  const laggingIds = new Set<string>();
  let counted = linking.size + queuedIds.size;
  for (const row of tx.query<{ doc_id: string; epoch: string; seq: number }>(LAGGING_HEADS_SQL, [
    registry.brainId,
  ]).rows) {
    const known = linking.has(row.doc_id) || queuedIds.has(row.doc_id);
    if (!known && counted > query.maxDocs) continue;
    if (!linkRewriteAdmitted(tx, row.doc_id, row.epoch)) continue;
    const name = registry.pathForId(parseDocId(row.doc_id));
    if (name === undefined) {
      unnamed++;
      continue;
    }
    lagging.push({ docId: row.doc_id, name, epoch: row.epoch, seq: Number(row.seq) });
    laggingIds.add(row.doc_id);
    if (!known) counted++;
  }
  const named = (ids: Iterable<string>): Candidate[] => {
    const candidates: Candidate[] = [];
    for (const docId of ids) {
      if (laggingIds.has(docId)) continue;
      const name = registry.pathForId(parseDocId(docId));
      if (name === undefined) unnamed++;
      else candidates.push({ docId, name });
    }
    return candidates;
  };
  const referrers = named(linking);
  const queued = named(queuedIds);
  if (unnamed > 0)
    log.warn(
      { unnamed, brainId: registry.brainId },
      'rename candidates left out pages the registry replica cannot name',
    );
  const withinBudget = referrers.length <= query.maxDocs;
  return {
    referrers,
    referrerBytes: withinBudget
      ? mirroredBytes(
          tx,
          referrers.map(({ docId }) => docId),
        )
      : undefined,
    queued,
    lagging,
    unindexedBytes:
      withinBudget && referrers.length + queued.length + lagging.length <= query.maxDocs
        ? mirroredBytes(
            tx,
            queued.map(({ docId }) => docId),
          ) +
          replayedBytes(
            tx,
            lagging.map(({ docId }) => docId),
          )
        : undefined,
  };
}

function readMirroredBatch(
  tx: BrainTransaction,
  batch: readonly Candidate[],
): { readonly heads: StoredHeadEntry[]; readonly lagging: LaggingCandidate[] } {
  const heads: StoredHeadEntry[] = [];
  const lagging: LaggingCandidate[] = [];
  for (const candidate of batch) {
    const state = readHeadMirrorState(tx, candidate.docId);
    if (state === undefined || state.deleted) continue;
    const replay = { ...candidate, epoch: state.epoch, seq: state.headSeq };
    if (state.mirrorLags) {
      lagging.push(replay);
      continue;
    }
    let head: ReturnType<typeof readMarkdownHead>;
    try {
      head = readMarkdownHead(tx, candidate.docId);
    } catch (error) {
      if (!(error instanceof StoredMarkdownManifestError) || state.headSeq <= 0) throw error;
      lagging.push(replay);
      continue;
    }
    if (head === undefined) continue;
    heads.push({
      name: candidate.name,
      content: head.mdText,
      changeKey: `${head.epoch}:${head.seq}`,
    });
  }
  return { heads, lagging };
}

async function* readCandidates(
  db: BrainDb,
  plan: CandidatePlan,
  batchSize: number,
  reported: UnreplayableReports,
): AsyncIterable<readonly StoredHeadEntry[]> {
  const replay = [...plan.lagging];
  const mirrored = [...plan.referrers, ...plan.queued];
  for (let start = 0; start < mirrored.length; start += batchSize) {
    const batch = mirrored.slice(start, start + batchSize);
    const read = await db.transaction((tx) => readMirroredBatch(tx, batch), { mode: 'deferred' });
    replay.push(...read.lagging);
    if (read.heads.length > 0) yield read.heads;
  }
  for (let start = 0; start < replay.length; start += batchSize) {
    const heads: StoredHeadEntry[] = [];
    for (const lagging of replay.slice(start, start + batchSize)) {
      const read = await readLaggingHead(db, lagging, reported);
      if (read.outcome !== 'omitted') heads.push(read.head);
    }
    if (heads.length > 0) yield heads;
  }
}

export function createRenameCandidateReader(options: {
  readonly db: BrainDb;
  readonly registry: DocNameResolver & DocLineageResolver;
  readonly batchSize?: number;
  readonly warm?: () => Promise<void>;
}): RenameCandidateReader {
  const { db, registry, batchSize = RENAME_CANDIDATE_READ_BATCH, warm } = options;
  const reported: UnreplayableReports = new Map();
  return async (query): Promise<RenameCandidates> => {
    const planOnce = () =>
      db.transaction(
        (tx) => {
          const notReady = query.stage === 'before-commit' ? renameFenceNotReady(tx) : undefined;
          return notReady === undefined
            ? { kind: 'planned' as const, plan: planCandidates(tx, registry, query) }
            : { kind: 'not-ready' as const, condition: notReady };
        },
        { mode: 'deferred' },
      );
    let planned = await planOnce();
    if (planned.kind === 'not-ready' && warm !== undefined) {
      await warm();
      planned = await planOnce();
    }
    if (planned.kind === 'not-ready')
      return { linkIndex: 'incomplete', condition: planned.condition };
    const { plan } = planned;
    return {
      linkIndex: 'complete',
      referrers: { docs: plan.referrers.length, bytes: plan.referrerBytes },
      unindexed: {
        docs: plan.queued.length + plan.lagging.length,
        bytes: plan.unindexedBytes,
      },
      read: () => readCandidates(db, plan, batchSize, reported),
    };
  };
}
