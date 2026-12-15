import {
  type BrainCapacityReader,
  type BrainSpaceReader,
  type DocId,
  type FolderSyncStore,
  getLogger,
  type HostNameRules,
  incrementLedgerAppendDiscarded,
  incrementLedgerAppendRefusal,
  incrementLedgerAppendRetry,
  type Lease,
  parseDocId,
  type RuntimeLogger,
  type SkillCopyPlacementStore,
  type SkillImportRecordStore,
  type StorageProviders,
  type WorkspaceStorageGate,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { DocLogArchive } from './archive/archive-mode.ts';
import { parseBrainId } from './brain-id.ts';
import { SqliteChangeSignal } from './change-signal/change-signal.ts';
import {
  alarmSchedulingTransaction,
  type BrainTransaction,
  type Synchronous,
} from './db/contract.ts';
import { assertDbReachable } from './db/health.ts';
import { registerLaneDepthGauge } from './db/lane-depth.ts';
import type { BrainDb } from './db/open.ts';
import { ArchivedReadGate } from './doclog/archived-reads.ts';
import { readLogHead } from './doclog/log-state.ts';
import { createSqliteFolderSyncStore } from './folder-sync/store.ts';
import { SqliteHistoryStore } from './history/history-store.ts';
import type { HistoryLineagePolicy } from './history/lineage-policy.ts';
import type { SqliteLeaseHandle, SyncLeaseQueryExecutor } from './lease/lease.ts';
import { SqliteLease } from './lease/lease.ts';
import { markEmptyLinkTablesBuilt } from './link-tables/built-marker.ts';
import { linkCatalogObserver } from './link-tables/observer.ts';
import { clearLinkRenameWindows } from './link-tables/rename-window.ts';
import { SqliteNamespaceRepository } from './namespace/repository.ts';
import type { FenceGuard } from './persistence/append.ts';
import { UpdateAppender } from './persistence/append.ts';
import { resolveSocketActorFromContext, type SocketEditTracer } from './persistence/capture.ts';
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_TRAILING_MS,
  HeadMirrorProjector,
  refreshHeadPageMeta,
} from './persistence/head-mirror.ts';
import { KeyframeWriter } from './persistence/keyframe.ts';
import {
  type AppendedConsumer,
  appendedSink,
  createSqlitePersistence,
  type SocketWriteAdmission,
  type SqlitePersistence,
  type StagedWritePublisher,
} from './persistence/persistence.ts';
import { DEFAULT_MAX_DOC_BYTES } from './persistence/size-limit.ts';
import { registerHistoryStorageGauge } from './persistence/storage-growth.ts';
import type { AssetVersionRecorded } from './registry/catalog/asset-versions.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry/registry.ts';
import type { UploadQuota } from './registry/uploads/upload-records.ts';
import {
  DEFAULT_SEARCH_DEBOUNCE,
  HeadMirrorProjection,
  reconcileMovedHeadMirrors,
  reconcileRevivedRenameWaits,
} from './search-projection.ts';
import { createSkillCopyPlacementStore } from './skill-copy-placements.ts';
import { createSkillImportRecordStore } from './skill-imports.ts';
import { createBrainSpaceReader } from './space-reader.ts';

export { InvalidBrainIdError, parseBrainId } from './brain-id.ts';

const defaultLog = getLogger('sqlite-storage:bundle');

const DEFAULT_BRAIN_ID = '00000000-0000-0000-0000-000000000000';

const DEFAULT_LEASE_TTL_MS = 30_000;

export const APPENDED_UPDATES_SINCE =
  'SELECT doc_id, epoch, COUNT(*) AS count, SUM(total_bytes) AS bytes FROM doc_updates NOT INDEXED WHERE rowid > ? GROUP BY doc_id, epoch';

export interface BrainStorageOptions {
  readonly persistedSearch?: boolean;
  readonly mentionByteBudget?: number;
  readonly db: BrainDb;
  readonly archive: DocLogArchive;
  readonly holderId: string;
  readonly brainId?: string;
  readonly serverInstanceId?: string;
  readonly leaseKey?: string;
  readonly ttlMs?: number;
  readonly heartbeatIntervalMs?: number | false;
  readonly leaseTakeover?: boolean;
  readonly keyframeCadence?: number;
  readonly log?: Pick<RuntimeLogger, 'info' | 'warn'>;
  readonly headMirrorTrailingMs?: number;
  readonly headMirrorMaxWaitMs?: number;
  readonly headMirrorHold?: () => Promise<void>;
  readonly headMirrorSweepConcurrency?: number;
  readonly yieldToWrites?: () => Promise<number>;
  readonly maxDocBytes?: number;
  readonly pageGrowthLimit?: number;
  readonly socketEditTracer?: SocketEditTracer;
  readonly appendedConsumers?: readonly AppendedConsumer[];
  readonly socketWriteAdmission?: SocketWriteAdmission;
  readonly residentLifetimes?: true;
  readonly stagedWritePublisher?: StagedWritePublisher;
  readonly localDiskNameRules?: HostNameRules;
  readonly recordsAssetVersions?: boolean;
  readonly onAssetVersionRecorded?: AssetVersionRecorded;
  readonly historyLineage?: HistoryLineagePolicy;
  readonly deletedDocCleanup?: true;
  readonly trashLifetimeMs?: number;
  readonly workspaceStorage?: WorkspaceStorageGate;
  readonly onRemoved?: () => void;
  readonly storageQuota?: UploadQuota;
}

export type BrainStorageBundle = Omit<StorageProviders, 'assetStore'> & {
  readonly historyStore: SqliteHistoryStore;
  readonly docRegistry: SqliteDocRegistry;
  readonly changeSignal: SqliteChangeSignal;
  readonly collaborationPersistence: SqlitePersistence &
    Required<Pick<SqlitePersistence, 'onAppended' | 'statStoredHeads'>>;
  readonly namespaceRepository: SqliteNamespaceRepository;
  readonly folderSync: FolderSyncStore;
  readonly capacity: BrainCapacityReader;
  readonly spaceReader: BrainSpaceReader;
  readonly skillImports: SkillImportRecordStore;
  readonly skillCopyPlacements: Required<SkillCopyPlacementStore>;
  readonly archive: DocLogArchive;
  readonly transactCanonical: <T>(body: (tx: BrainTransaction) => Synchronous<T>) => Promise<T>;
};

export async function createBrainStorageProviders(
  options: BrainStorageOptions,
): Promise<BrainStorageBundle> {
  const {
    db,
    holderId,
    ttlMs = DEFAULT_LEASE_TTL_MS,
    heartbeatIntervalMs = Math.floor(ttlMs / 3),
    maxDocBytes = DEFAULT_MAX_DOC_BYTES,
  } = options;
  const brainId = parseBrainId(options.brainId ?? DEFAULT_BRAIN_ID);
  const leaseKey = options.leaseKey ?? brainId;

  if (brainId === DEFAULT_BRAIN_ID) {
    (options.log ?? defaultLog).warn(
      { brainId },
      'Storage providers are using the default brain ID; pass brainId explicitly to select the intended brain.',
    );
  }

  await assertDbReachable(db);

  registerHistoryStorageGauge(db);
  registerLaneDepthGauge(db);

  const realLease = new SqliteLease({
    db,
    leaseKey,
    holderId,
    ttlMs,
    heartbeatIntervalMs: heartbeatIntervalMs === false ? undefined : heartbeatIntervalMs,
    takeover: options.leaseTakeover,
  });
  let handle: SqliteLeaseHandle | undefined;
  const lease: Lease = {
    acquire: async () => {
      handle = await realLease.acquire();
      return handle;
    },
  };
  const fence: FenceGuard = {
    assertFenceTokenSync: (executor: SyncLeaseQueryExecutor): undefined => {
      if (!handle) throw new Error(`cannot write before lease ${leaseKey} is acquired`);
      return handle.assertFenceTokenSync(executor);
    },
  };

  const links = linkCatalogObserver(() => db.now());
  const registry = await createSqliteDocRegistry({
    db,
    maxDocBytes,
    brainId,
    fence,
    localDiskNameRules: options.localDiskNameRules,
    recordsAssetVersions: options.recordsAssetVersions,
    onAssetVersionRecorded: options.onAssetVersionRecorded,
    storageQuota: options.storageQuota,
    observer: {
      ...links,
      docsRevived: (tx, docIds) => {
        reconcileRevivedRenameWaits(tx, docIds, db.now());
        links.docsRevived(tx, docIds);
      },
      docKindChanged: (tx, docId) => {
        refreshHeadPageMeta(tx, docId);
        links.docKindChanged(tx, docId);
      },
      ...(options.persistedSearch
        ? { docsMoved: (tx, docIds) => reconcileMovedHeadMirrors(tx, docIds, db.now()) }
        : {}),
      ...(options.onRemoved === undefined ? {} : { removed: options.onRemoved }),
    },
    ...(options.residentLifetimes === true ? { publicationReadiness: true } : {}),
    ...(options.deletedDocCleanup === true ? { deletedDocCleanup: true } : {}),
    ...(options.trashLifetimeMs === undefined ? {} : { trashLifetimeMs: options.trashLifetimeMs }),
    ...(options.workspaceStorage === undefined
      ? {}
      : { workspaceStorage: options.workspaceStorage }),
  });
  await db.transaction((tx) => {
    clearLinkRenameWindows(tx);
    markEmptyLinkTablesBuilt(tx);
  });

  const appender = new UpdateAppender({
    db,
    fence,
    searchDebounce: {
      trailingMs: options.headMirrorTrailingMs ?? DEFAULT_TRAILING_MS,
      maxWaitMs: options.headMirrorMaxWaitMs ?? DEFAULT_MAX_WAIT_MS,
    },
    retry: {
      onRetryAttempt: incrementLedgerAppendRetry,
      onRefusal: () => incrementLedgerAppendRefusal(),
      onDiscard: (_cause, _episode, delta) =>
        incrementLedgerAppendDiscarded(delta.updates, delta.bytes),
    },
  });
  const keyframeWriter = new KeyframeWriter({
    db,
    cadence: options.keyframeCadence,
    log: options.log,
  });
  const changeSignal = new SqliteChangeSignal(registry);
  await changeSignal.loadMarkdownBytes(db);
  const headMirror = options.persistedSearch
    ? undefined
    : new HeadMirrorProjector({
        db,
        registry,
        trailingMs: options.headMirrorTrailingMs,
        maxWaitMs: options.headMirrorMaxWaitMs,
        hold: options.headMirrorHold,
        onProjected: (docId, markdownBytes, version) => {
          changeSignal.recordMarkdownBytes(docId, markdownBytes, version);
          changeSignal.advanceContentGeneration();
        },
      });
  const appendListeners = new Set<(docId: DocId) => void>();
  const appendedConsumers: readonly AppendedConsumer[] = [
    ...(options.appendedConsumers ?? []),
    {
      recordAppend: async ({ docId }) => {
        for (const listener of appendListeners) listener(docId);
      },
    },
  ];
  const archivedReads = new ArchivedReadGate();
  const collaborationPersistence = createSqlitePersistence({
    db,
    registry,
    archive: options.archive.archive,
    archivedReads,
    replayPendingSearchHeads: options.persistedSearch === true,
    ...(options.mentionByteBudget === undefined
      ? {}
      : { mentionByteBudget: options.mentionByteBudget }),
    ...(options.headMirrorSweepConcurrency === undefined
      ? {}
      : { headMirrorSweepConcurrency: options.headMirrorSweepConcurrency }),
    ...(options.yieldToWrites === undefined ? {} : { yieldToWrites: options.yieldToWrites }),
    write: {
      appender,
      fence,
      brainId,
      resolveActor: resolveSocketActorFromContext,
      maxDocBytes,
      ...(options.pageGrowthLimit === undefined
        ? {}
        : { pageGrowthLimit: options.pageGrowthLimit }),
      keyframeWriter,
      headMirror,
      socketEditTracer: options.socketEditTracer,
      socketWriteAdmission: options.socketWriteAdmission,
      appendedConsumers,
      ...(options.residentLifetimes === true ? { residentLifetimes: true } : {}),
      ...(options.stagedWritePublisher === undefined
        ? {}
        : { stagedWritePublisher: options.stagedWritePublisher }),
    },
  });

  const historyStore = new SqliteHistoryStore({
    brainId,
    db,
    registry,
    fence,
    archive: options.archive.archive,
    archivedReads,
    ...(options.historyLineage === undefined ? {} : { lineage: options.historyLineage }),
  });
  return {
    async transactCanonical<T>(body: (tx: BrainTransaction) => Synchronous<T>): Promise<T> {
      const committed = await alarmSchedulingTransaction(db, (tx) => {
        fence.assertFenceTokenSync(tx);
        const before =
          tx.query<{ position: number }>(
            'SELECT COALESCE(MAX(rowid), 0) AS position FROM doc_updates',
          ).rows[0]?.position ?? 0;
        const value = body(tx);
        const appended = tx
          .query<{ doc_id: string; epoch: string; count: number; bytes: number }>(
            APPENDED_UPDATES_SINCE,
            [before],
          )
          .rows.map((row) => ({
            docId: parseDocId(row.doc_id),
            epoch: row.epoch,
            count: row.count,
            bytes: Number(row.bytes),
          }));
        for (const row of appended)
          HeadMirrorProjection.enqueue(
            tx,
            row.docId,
            row.epoch,
            readLogHead(tx, row.docId, row.epoch),
            db.now(),
            DEFAULT_SEARCH_DEBOUNCE,
          );
        return { value, appended };
      });
      for (const row of committed.appended) {
        appendedSink('keyframe', keyframeWriter)(row.docId, row.epoch, row.count, row.bytes);
        if (headMirror) {
          appendedSink('head-mirror', headMirror)(row.docId, row.epoch, row.count, row.bytes);
        }
        for (const consumer of appendedConsumers) {
          appendedSink('appended-consumer', consumer)(row.docId, row.epoch, row.count, row.bytes);
        }
      }
      return committed.value;
    },
    docRegistry: registry,
    collaborationPersistence: {
      ...collaborationPersistence,
      onAppended: (listener) => {
        appendListeners.add(listener);
        return () => {
          appendListeners.delete(listener);
        };
      },
    },
    namespaceRepository: new SqliteNamespaceRepository(db, brainId, registry),
    historyStore,
    changeSignal,
    lease,
    skillCopyPlacements: createSkillCopyPlacementStore(db, brainId),
    skillImports: createSkillImportRecordStore(db, brainId),
    skillBaselines: historyStore,
    folderSync: createSqliteFolderSyncStore(db, brainId, fence),
    capacity: db.capacity,
    spaceReader: createBrainSpaceReader(db, brainId),
    archive: options.archive,
  };
}
