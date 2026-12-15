import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type AgentDirectWrite,
  type AgentWriteAuthorization,
  AgentWriteRefusedError,
  AsyncMutex,
  acquireDocumentMutation,
  assertBrainMutationAuthority,
  assertNeverResidentBinding,
  type CollaborationPersistence,
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  currentResidentLifetime,
  type DocId,
  type DocLifetime,
  DocumentClosingError,
  type DocumentLineage,
  type DocumentSettlementSink,
  decodedUpdateIsRepresented,
  flashAgentWrite,
  type GuardedOpen,
  getLogger,
  isFirstEditView,
  isReservedForUserTree,
  isSystemDoc,
  isYjsUpdateIntegrated,
  type ResidentReconciliation,
  type SocketEditWriter,
  StagedPublicationUnsettledError,
  type StagedResidentWriter,
  StagedTargetChangedError,
  type StagedWriteFlash,
  type StagedWriterPublication,
  type StagedWritesCommit,
  type StagedWritesOutcome,
  StaleStagedWriteError,
  SYSTEM_ACTOR,
  sameDocumentState,
  type UndoDirectWrite,
  type UnsettledResident,
  type WriteRefusalEvent,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { Archive } from '../archive/archive.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import type { BrainDb } from '../db/open.ts';
import type { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { reportLogGap } from '../doclog/gaps.ts';
import { blockLog, findLogGap } from '../doclog/log-state.ts';
import { readCommittedCommand } from '../doclog/recent-writes.ts';
import { createStoredStateReplayer } from '../doclog/version-read.ts';
import {
  linkRenameWindows,
  type RewrittenPageLinks,
  writeRewrittenPageLinks,
} from '../link-tables/rename-window.ts';
import { RESIDUAL_ACTOR, RESIDUAL_DERIVE_SESSION } from '../writer-sessions.ts';
import {
  type AppendInput,
  type AppendResult,
  DuplicateCommandError,
  type ExpectedHead,
  type FenceGuard,
  fingerprintCommand,
  SegmentRefusedError,
  StaleLineageAppendError,
  type UpdateAppender,
} from './append.ts';
import {
  captureAgentWrite,
  captureUndoWrite,
  createSocketCaptureHook,
  type DocLineageResolver,
  isContentSyncFrame,
  type SocketEditTracer,
} from './capture.ts';
import { classifyPendingStructs, gapSpanAttributes, runGapDetector } from './gap-detector.ts';
import type { HeadMirrorProjector } from './head-mirror.ts';
import {
  createMirroredHeadReader,
  createMirroredHeadsMentioningReader,
  createRecentWritesReader,
  createStoredHeadStatReader,
  createStoredHeadsReader,
  type DocNameResolver,
} from './head-mirror-read.ts';
import { sweepHeadMirror } from './head-mirror-sweep.ts';
import type { KeyframeWriter } from './keyframe.ts';
import { assertNotQuarantined, runInSpan } from './rebuild-guard.ts';
import { CLOUD_LOAD_ORIGIN, epochCarrierClientId, replayDocStateInTransaction } from './replay.ts';
import { createResidentLifetimeLedger, type ResidentLifetimeLedger } from './resident-lifetimes.ts';
import { appendResidualUpdate, attachResidualListener, CaptureWindowRegistry } from './residual.ts';
import { createStoredHeadReader, type ReplayedSink } from './stored-head-read.ts';
import { createStoredStateSizeReader, readStoredBytes } from './stored-state-size.ts';

const log = getLogger('sqlite-storage:persistence');

type AppendedSink = (docId: DocId, epoch: string, count: number, bytes: number) => void;

export interface AppendedConsumer {
  recordAppend(input: {
    readonly docId: DocId;
    readonly epoch: string;
    readonly count: number;
    readonly bytes: number;
  }): Promise<unknown>;
}

const STALE_SET_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

const SEGMENT_SETTLE_MS = 5_000;

const RECONCILE_SESSION = 'residual-reconcile';

const CLOSE_STAMP_STATUSES: readonly unknown[] = ['renamed', 'deleted-upstream'];

function sameLifetime(lifetime: DocLifetime, docId: DocId, epoch: string): boolean {
  return lifetime.docId === docId && lifetime.epoch === epoch;
}

function clearReplayedCloseStamp(document: Y.Doc): void {
  const lifecycle = document.getMap(LIFECYCLE_ROOT);
  if (!CLOSE_STAMP_STATUSES.includes(lifecycle.get('status'))) return;
  document.transact(() => {
    lifecycle.delete('status');
    lifecycle.delete('newPath');
  }, CLOUD_LOAD_ORIGIN);
}

function applyEpochCarrier(document: Y.Doc, lineage: DocumentLineage): void {
  const epochCarrier = new Y.Doc();
  epochCarrier.clientID = epochCarrierClientId(lineage.id, lineage.epoch);
  epochCarrier.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, lineage.epoch);
  epochCarrier.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, lineage.id);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(epochCarrier), CLOUD_LOAD_ORIGIN);
  epochCarrier.destroy();
}

function delayUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    function onAbort(): void {
      clearTimeout(timer);
      resolve(false);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function replayedSink(consumer: Pick<KeyframeWriter, 'recordReplay'>): ReplayedSink {
  return (docId, epoch, replayed) => {
    try {
      consumer.recordReplay({ docId, epoch, replayed });
    } catch (err) {
      log.error(
        { err: dbErrorFields(err), docId, epoch, consumer: 'keyframe' },
        'cloud replay consumer recordReplay unexpectedly failed',
      );
    }
  };
}

export function appendedSink(name: string, consumer: AppendedConsumer): AppendedSink {
  const onBreach = (err: unknown, docId: DocId, epoch: string, phase: 'threw' | 'rejected') => {
    log.error(
      { err: dbErrorFields(err), docId, epoch, consumer: name, phase },
      'cloud append consumer recordAppend unexpectedly failed',
    );
  };
  return (docId, epoch, count, bytes) => {
    try {
      void consumer
        .recordAppend({ docId, epoch, count, bytes })
        .catch((err: unknown) => onBreach(err, docId, epoch, 'rejected'));
    } catch (err) {
      onBreach(err, docId, epoch, 'threw');
    }
  };
}

const LOAD_SPAN_NAME = 'persistence.cloud.load';

const LOAD_TAIL_ROWS_ATTR = 'persistence.cloud.load.tail_rows';

const STAGED_APPLY_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'staged-apply' },
} as const;

function applyCommittedUpdate(
  document: Y.Doc,
  update: Uint8Array,
  flash?: StagedWriteFlash,
): Uint8Array | null {
  const derived: Uint8Array[] = [];
  let published: Uint8Array | undefined;
  let flashed = false;
  const onUpdate = (bytes: Uint8Array, origin: unknown): void => {
    if (origin === STAGED_APPLY_ORIGIN) published = bytes;
    else derived.push(bytes);
  };
  document.on('update', onUpdate);
  try {
    document.transact(() => {
      const sourceBefore = flash && document.getText('source').toString();
      Y.applyUpdate(document, update);
      flashed = flashAgentWrite(document, sourceBefore, flash);
    }, STAGED_APPLY_ORIGIN);
  } finally {
    document.off('update', onUpdate);
  }
  if (flashed && published !== undefined)
    derived.unshift(Y.diffUpdate(published, Y.encodeStateVectorFromUpdate(update)));
  return derived.length === 0 ? null : Y.mergeUpdates(derived);
}

interface SqlitePersistenceWriteOptions {
  readonly appender: UpdateAppender;
  readonly fence?: FenceGuard;
  readonly brainId: string;
  readonly resolveActor?: (context: unknown) => SocketEditWriter;
  readonly maxDocBytes?: number;
  readonly pageGrowthLimit?: number;
  readonly keyframeWriter?: KeyframeWriter;
  readonly headMirror?: HeadMirrorProjector;
  readonly socketEditTracer?: SocketEditTracer;
  readonly appendedConsumers?: readonly AppendedConsumer[];
  readonly socketWriteAdmission?: SocketWriteAdmission;
  readonly residentLifetimes?: true;
  readonly stagedWritePublisher?: StagedWritePublisher;
}

export type StagedWritePublisher = (
  document: Y.Doc,
  documentName: DocumentPath,
  writer?: StagedWriterPublication,
) => ((update: Uint8Array, flash?: StagedWriteFlash) => Uint8Array | null) | undefined;

export type SocketWriteFrame = Parameters<
  NonNullable<CollaborationPersistence['extension']['beforeSync']>
>[0];

export interface SocketWriteAdmission {
  (
    frame: SocketWriteFrame,
    persist: (authority: { assertCurrent(): void }) => Promise<void>,
  ): Promise<void>;
  readonly prepare?: (frame: SocketWriteFrame) => Promise<boolean>;
}

export interface SqlitePersistenceOptions {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver & DocNameResolver;
  readonly write?: SqlitePersistenceWriteOptions;
  readonly replayPendingSearchHeads?: boolean;
  readonly mentionByteBudget?: number;
  readonly headMirrorSweepConcurrency?: number;
  readonly yieldToWrites?: () => Promise<number>;
  readonly archive: Archive;
  readonly archivedReads: ArchivedReadGate;
}

export interface CommittedRevisionPublication {
  readonly observe?: <T>(apply: () => T) => T;
  readonly applyUpdate?: (document: Y.Doc, update: Uint8Array) => Uint8Array | null;
}

export interface SqlitePersistence extends CollaborationPersistence {
  publishCommittedRevision(
    document: Y.Doc,
    documentName: DocumentPath,
    version: { readonly epoch: string; readonly seq: number },
    publication?: CommittedRevisionPublication,
  ): Promise<void>;
}

export function createSqlitePersistence(
  options: SqlitePersistenceOptions,
): SqlitePersistence & Required<Pick<SqlitePersistence, 'statStoredHeads'>> {
  const { db, registry, write } = options;

  const captureWindows = new CaptureWindowRegistry();
  let settlement: DocumentSettlementSink | undefined;

  const sinks: AppendedSink[] = [];
  if (write?.keyframeWriter) sinks.push(appendedSink('keyframe', write.keyframeWriter));
  const headMirror = write?.headMirror;
  if (headMirror) sinks.push(appendedSink('head-mirror', headMirror));
  for (const consumer of write?.appendedConsumers ?? [])
    sinks.push(appendedSink('appended-consumer', consumer));
  const onAppended =
    sinks.length === 0
      ? undefined
      : (docId: DocId, epoch: string, count: number, bytes: number): void => {
          for (const sink of sinks) sink(docId, epoch, count, bytes);
        };
  if (onAppended) write?.appender.onRetainedLanded(onAppended);
  const refusalListeners = new Set<(lineage: DocumentLineage, event: WriteRefusalEvent) => void>();
  const announceRefusal = (lineage: DocumentLineage, event: WriteRefusalEvent): void => {
    for (const listener of refusalListeners) listener(lineage, event);
  };
  write?.appender.onSegmentRefused((doc, epoch, cause) => {
    announceRefusal({ id: doc, epoch }, { kind: 'refused', cause });
  });
  write?.appender.onWriteLanded((doc, epoch) => {
    announceRefusal({ id: doc, epoch }, { kind: 'cleared' });
  });
  write?.appender.onSegmentCleared((doc, epoch) => {
    settlement?.retainedLanded({ id: doc, epoch });
    announceRefusal({ id: doc, epoch }, { kind: 'cleared' });
  });
  const onReplayed = write?.keyframeWriter ? replayedSink(write.keyframeWriter) : undefined;

  if (headMirror && options.replayPendingSearchHeads)
    throw new Error(
      'replayPendingSearchHeads cannot be combined with write.headMirror: a store with a head mirror projector replays its stale mirrors instead',
    );
  const readStoredHeads = createStoredHeadsReader({
    db,
    registry,
    replayLagging: headMirror
      ? 'stale-mirror'
      : options.replayPendingSearchHeads
        ? 'pending-search'
        : undefined,
    ...(options.mentionByteBudget === undefined
      ? {}
      : { mentionByteBudget: options.mentionByteBudget }),
  });
  const readMirroredHead = createMirroredHeadReader({ db, registry });
  const mirroredHeadsMentioning = createMirroredHeadsMentioningReader({ db, registry });
  const renameWindows = linkRenameWindows(db);
  const statStoredHeads = createStoredHeadStatReader({ db, registry });
  const replayStoredState = createStoredStateReplayer({
    db,
    registry,
    archive: options.archive,
    reads: options.archivedReads,
  });
  const recentlyWrittenDocs = createRecentWritesReader({ db, registry });
  const findCommittedCommand = (
    session: string,
    principal: string,
    command: string,
    since: number,
    stdinDigest?: string,
  ) =>
    db.transaction(
      (tx) =>
        readCommittedCommand(tx, {
          session,
          principal,
          since,
          hash: fingerprintCommand(command, stdinDigest).hash,
        }),
      { mode: 'deferred' },
    );

  const readStoredHead = createStoredHeadReader({ db, registry, onReplayed });
  const readStoredStateSize = createStoredStateSizeReader({ db, registry });
  const rebuildGuard = db.rebuildGuard;
  const guardOpen =
    rebuildGuard === undefined
      ? undefined
      : async (name: DocumentPath): Promise<GuardedOpen> => {
          const lineage = registry.lookupForLoad(name);
          if (lineage === undefined) return { kind: 'admitted', run: (body) => body() };
          const admission = await rebuildGuard.admit({
            caller: 'open',
            docId: lineage.id,
            epoch: lineage.epoch,
            storedBytes: await readStoredBytes(
              db,
              lineage.id,
              lineage.epoch,
              Number.MAX_SAFE_INTEGER,
            ),
          });
          if (admission.kind === 'refused') return admission;
          if (admission.kind === 'unwatched') return { kind: 'admitted', run: (body) => body() };
          return { kind: 'admitted', run: (body) => runInSpan(admission, body) };
        };

  const loadedBeforeRegistration = new WeakSet<Y.Doc>();
  const admissions = new WeakMap<Y.Doc, Promise<void>>();
  const lifetimes =
    write?.residentLifetimes === true ? createResidentLifetimeLedger(registry) : undefined;

  const admitLoadedBeforeRegistration = (
    document: Y.Doc,
    documentName: DocumentPath,
  ): Promise<void> | undefined => {
    const pending = admissions.get(document);
    if (pending) return pending;
    if (!loadedBeforeRegistration.has(document)) return undefined;
    if (lifetimes && !lifetimes.admitsFirstEdit(document)) return undefined;
    const lineage = registry.lookupForLoad(documentName);
    if (!lineage) return undefined;
    loadedBeforeRegistration.delete(document);
    const admission = loadRegistered(document, documentName, lineage).catch((error: unknown) => {
      admissions.delete(document);
      if (lifetimes) lifetimes.endFirstEdit(document);
      else loadedBeforeRegistration.add(document);
      throw error;
    });
    admissions.set(document, admission);
    return admission;
  };

  const directWriteRefusal = (name: DocumentPath, refused: string): Error =>
    registry.lookupForLoad(name) === undefined
      ? new AgentWriteRefusedError(
          'document-not-registered',
          `${refused}: ${name} is absent from the registry`,
        )
      : new DocumentClosingError(name);

  const writableLineage = async (
    ledger: ResidentLifetimeLedger,
    document: Y.Doc,
    name: DocumentPath,
    refused: string,
  ): Promise<{ readonly id: DocId; readonly epoch: string }> => {
    const before = ledger.binding(document, name);
    switch (before.kind) {
      case 'first-edit':
        await admitLoadedBeforeRegistration(document, name);
        break;
      case 'current':
      case 'ended':
      case 'invalid':
        break;
      default:
        assertNeverResidentBinding(before);
    }
    const lifetime = currentResidentLifetime(ledger.binding(document, name));
    if (lifetime === undefined) throw directWriteRefusal(name, refused);
    return { id: lifetime.docId, epoch: lifetime.epoch };
  };

  const writeGuard = (
    document: Y.Doc,
    name: DocumentPath,
    lineage: { readonly id: DocId; readonly epoch: string },
    refused: string,
  ) =>
    lifetimes === undefined
      ? {}
      : {
          assertWritable: () => {
            const lifetime = currentResidentLifetime(lifetimes.binding(document, name));
            if (lifetime === undefined || !sameLifetime(lifetime, lineage.id, lineage.epoch))
              throw directWriteRefusal(name, refused);
          },
        };

  const cleanRefusal = (error: unknown, mutated: boolean, name: DocumentPath, refused: string) =>
    lifetimes !== undefined && !mutated && error instanceof StaleLineageAppendError
      ? directWriteRefusal(name, refused)
      : error;

  const extension: CollaborationPersistence['extension'] = {
    async onLoadDocument({ context, document, documentName: roomName }) {
      if (isSystemDoc(roomName)) return;
      const documentName = storedDocumentPath(roomName);

      const lineage = registry.lookupForLoad(documentName);
      if (!lineage) {
        if (isFirstEditView(context)) {
          log.debug({ documentName }, 'load for a page its first edit will create; leaving empty');
          lifetimes?.markFirstEdit(document);
        } else
          log.warn({ documentName }, 'load for a name absent from the registry; leaving empty');
        loadedBeforeRegistration.add(document);
        return;
      }

      await loadRegistered(document, documentName, lineage);
    },
  };

  async function loadRegistered(
    document: Y.Doc,
    documentName: DocumentPath,
    lineage: { readonly id: DocId; readonly epoch: string },
  ): Promise<void> {
    let loadedSeq = 0;
    await withSpan(LOAD_SPAN_NAME, {}, async (span) => {
      const { replayed, firstMissingSeq } = await db.transaction(
        (tx) => ({
          replayed: (() => {
            assertNotQuarantined(rebuildGuard, {
              caller: 'open',
              docId: lineage.id,
              epoch: lineage.epoch,
            });
            return replayDocStateInTransaction(tx, document, lineage.id, lineage.epoch);
          })(),
          firstMissingSeq: findLogGap(tx, lineage.id, lineage.epoch),
        }),
        { mode: 'deferred' },
      );
      span.setAttribute(LOAD_TAIL_ROWS_ATTR, replayed.rows);
      loadedSeq = replayed.seq;
      if (firstMissingSeq !== null) {
        reportLogGap({ docId: lineage.id, epoch: lineage.epoch, firstMissingSeq }, 'load');
        if (write) await db.transaction((tx) => blockLog(tx, lineage.id, lineage.epoch, 'gap'));
      }
      onReplayed?.(lineage.id, lineage.epoch, replayed.rows);
      write?.keyframeWriter?.adopt({
        docId: lineage.id,
        epoch: lineage.epoch,
        doc: document,
        seq: replayed.seq,
        carrier: epochCarrierClientId(lineage.id, lineage.epoch),
      });

      const detection = runGapDetector(document, { docId: lineage.id, epoch: lineage.epoch });
      const gapAttrs = gapSpanAttributes(detection);
      if (gapAttrs) {
        for (const [key, value] of Object.entries(gapAttrs)) span.setAttribute(key, value);
      }
    });

    clearReplayedCloseStamp(document);
    applyEpochCarrier(document, lineage);

    if (write) {
      attachResidualListener({
        doc: document,
        appender: write.appender,
        captureWindows,
        lineage,
        brainId: write.brainId,
        onAppended,
        settlement: () => settlement,
      });
    }
    lifetimes?.bind(document, documentName, { docId: lineage.id, epoch: lineage.epoch });
    settlement?.loaded(document, lineage, loadedSeq);
  }

  if (!write) {
    return {
      seedStrategy: 'store-binary-is-identity',
      extension,
      readStoredHead,
      readStoredStateSize,
      ...(guardOpen === undefined ? {} : { guardOpen }),
      readStoredHeads,
      readStoredHeadsMentioning: readStoredHeads.mentioning,
      readStoredHeadsCapped: readStoredHeads.capped,
      readMirroredHead,
      mirroredHeadsMentioning,
      linkRenameWindows: renameWindows,
      statStoredHeads,
      replayStoredState,
      recentlyWrittenDocs,
      findCommittedCommand,
      publishCommittedRevision: async () => {
        throw new Error('Cannot publish through read-only persistence');
      },
    };
  }

  const socketHook = createSocketCaptureHook({
    appender: write.appender,
    capacity: db.capacity,
    registry,
    brainId: write.brainId,
    resolveActor: write.resolveActor,
    onAppended,
    onCaptured: (frame, lineage, seq) => {
      if (frame.connection)
        settlement?.captured(frame.document, frame.connection, lineage, seq, frame.payload);
    },
    admitCapture: (frame) =>
      frame.connection === undefined
        ? undefined
        : settlement?.admitCapture?.(frame.document, frame.connection),
    socketEditTracer: write.socketEditTracer,
    ...(lifetimes === undefined ? {} : { lifetimes }),
  });
  const { socketWriteAdmission } = write;
  extension.beforeSync = async (data) => {
    await admitLoadedBeforeRegistration(data.document, storedDocumentPath(data.documentName));
    if (!socketWriteAdmission || !isContentSyncFrame(data.type))
      return socketHook({ ...data, readOnly: data.connection?.readOnly === true });
    let persisted = false;
    await socketWriteAdmission(data, async (authority) => {
      await socketHook({ ...data, authority });
      persisted = true;
    });
    if (!persisted && !data.connection.readOnly)
      throw new Error('Socket write admission neither persisted nor refused a content frame');
  };

  const captureAgentWriteToLog = async (agentWrite: AgentDirectWrite): Promise<void> => {
    const refused = 'cannot append agent write';
    const lineage =
      lifetimes === undefined
        ? registry.lookupForLoad(agentWrite.documentName)
        : await writableLineage(lifetimes, agentWrite.document, agentWrite.documentName, refused);
    if (!lineage) {
      throw new AgentWriteRefusedError(
        'document-not-registered',
        `cannot append agent write: ${agentWrite.documentName} is absent from the registry`,
      );
    }
    if (
      agentWrite.expectedDocumentId !== undefined &&
      lineage.id !== agentWrite.expectedDocumentId
    ) {
      throw new AgentWriteRefusedError(
        'document-replaced',
        `cannot append agent write: ${agentWrite.documentName} now holds another document`,
      );
    }
    settlement?.assertResidentLineage(agentWrite.document, lineage);
    if (write.appender.isRefusing(lineage.id, lineage.epoch)) {
      throw new SegmentRefusedError(lineage.id, lineage.epoch);
    }
    db.capacity.assertGrowthAllowed('agent-write');
    const { actor, session, summary, onBehalfOf, writer } = agentWrite.attribution;
    const authorization: AgentWriteAuthorization = agentWrite.authority
      ? { authority: agentWrite.authority, createStage: agentWrite.createStage }
      : { authority: undefined, createStage: agentWrite.createStage };
    let mutated = false;
    let result: Awaited<ReturnType<typeof captureAgentWrite>>;
    try {
      result = await captureWindows.bracket(agentWrite.document, () =>
        captureAgentWrite(
          {
            appender: write.appender,
            doc: agentWrite.document,
            origin: agentWrite.origin,
            epoch: lineage.epoch,
            attribution: {
              actor,
              session,
              onBehalfOf: onBehalfOf ?? null,
              ...(writer === undefined ? {} : { writer }),
              workspace: write.brainId,
              doc: lineage.id,
              summary,
            },
            maxDocBytes: write.maxDocBytes,
            ...(write.pageGrowthLimit === undefined ||
            isReservedForUserTree(agentWrite.documentName)
              ? {}
              : { pageGrowthLimit: write.pageGrowthLimit }),
            onCommitted: agentWrite.onCommitted,
            settlement: {
              represented: (seq) => settlement?.appended(lineage, seq, agentWrite.document),
              unsettled: () =>
                settlement?.failed(agentWrite.document, lineage, 'resident-write-unsettled'),
            },
            ...writeGuard(agentWrite.document, agentWrite.documentName, lineage, refused),
            ...(agentWrite.liveRoute === undefined ? {} : { liveRoute: agentWrite.liveRoute }),
            onLiveEdited: () => {
              mutated = true;
            },
            ...authorization,
          },
          (doc, write) => agentWrite.mutate(doc, write),
        ),
      );
    } catch (error) {
      if (
        error instanceof CommittedWriteReplayError ||
        error instanceof CommittedWriteBookkeepingError
      )
        onAppended?.(lineage.id, lineage.epoch, error.stored.rows, error.stored.bytes);
      throw cleanRefusal(error, mutated, agentWrite.documentName, refused);
    }
    if (result) onAppended?.(lineage.id, lineage.epoch, result.rows, result.bytes);
  };

  const stagedCommitGate = new AsyncMutex();
  const replaysInto = (document: Y.Doc, lineage: DocumentLineage): boolean => {
    if (document.isDestroyed) return false;
    if (lifetimes === undefined) return true;
    const name = lifetimes.boundName(document);
    if (name === undefined) return false;
    const lifetime = currentResidentLifetime(lifetimes.binding(document, name));
    return lifetime !== undefined && sameLifetime(lifetime, lineage.id, lineage.epoch);
  };
  const targetsStillPresent = (document: Y.Doc, update: Uint8Array): boolean => {
    for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
      const structs = document.store.clients.get(client);
      if (!structs) return false;
      for (const { clock, len } of ranges) {
        const end = clock + len;
        if (end > Y.getState(document.store, client)) return false;
        for (
          let i = Y.findIndexSS(structs, clock);
          i < structs.length && structs[i].id.clock < end;
          i++
        ) {
          if (structs[i].deleted) return false;
        }
      }
    }
    return true;
  };

  const prepareResidentWriter = async (
    writer: StagedResidentWriter,
    lineage: DocumentLineage,
  ): Promise<Y.Snapshot> => {
    if (!(await write.appender.settleSegment(lineage.id, lineage.epoch, SEGMENT_SETTLE_MS))) {
      throw new StagedPublicationUnsettledError({
        cause: new SegmentRefusedError(lineage.id, lineage.epoch),
      });
    }
    const doc = writer.document;
    if (!replaysInto(doc, lineage)) throw new StagedPublicationUnsettledError();
    const updates: Uint8Array[] = [];
    const record = (update: Uint8Array) => updates.push(update);
    const failures: unknown[] = [];
    doc.on('update', record);
    try {
      if (!captureWindows.hold(doc, writer.settle)) {
        failures.push(new StagedPublicationUnsettledError());
      }
    } catch (error) {
      failures.push(error);
    } finally {
      doc.off('update', record);
    }
    const settled = Y.snapshot(doc);
    if (updates.length > 0) {
      try {
        const update = Y.mergeUpdates(updates);
        await appendResidualUpdate(
          {
            doc,
            appender: write.appender,
            lineage,
            brainId: write.brainId,
            onAppended,
            settlement: () => settlement,
          },
          update,
          RESIDUAL_DERIVE_SESSION,
        );
        try {
          const durable = await replayLive(lineage);
          if (!durable) throw new StagedPublicationUnsettledError();
          try {
            if (!isYjsUpdateIntegrated(durable.doc, Y.decodeUpdate(update))) {
              throw new StagedPublicationUnsettledError();
            }
          } finally {
            durable.doc.destroy();
          }
        } catch (error) {
          settlement?.failed(doc, lineage, 'residual-append-failed');
          throw error;
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      log.warn(
        { errors: failures.map(dbErrorFields), documentName: writer.documentName },
        'staged write was refused while settling editor changes',
      );
      throw new StagedPublicationUnsettledError({
        cause: failures.length === 1 ? failures[0] : new AggregateError(failures),
      });
    }
    return settled;
  };

  const commitStagedWrites = (commit: StagedWritesCommit): Promise<StagedWritesOutcome> =>
    stagedCommitGate.run(async () => {
      const releases: (() => void)[] = [];
      const locked = new Set<Y.Doc>();
      const residents = new Map<DocumentPath, Y.Doc>();
      const lockDocument = async (document: Y.Doc) => {
        if (locked.has(document)) return;
        releases.push(await acquireDocumentMutation(document));
        locked.add(document);
      };
      try {
        const reserved = new Set<StagedResidentWriter>();
        if (
          write.stagedWritePublisher !== undefined &&
          commit.reserveResidentWriters !== undefined
        ) {
          for (const { documentName, residentWriter } of commit.writes) {
            if (
              residentWriter === undefined ||
              residentWriter.documentName !== documentName ||
              reserved.has(residentWriter) ||
              registry.lookupForLoad(documentName)?.epoch !== residentWriter.epoch ||
              (await commit.residentDocument(documentName)) !== residentWriter.document
            )
              continue;
            reserved.add(residentWriter);
          }
          if (reserved.size > 0) releases.push(await commit.reserveResidentWriters([...reserved]));
        }
        for (const name of [...new Set(commit.writes.map((write) => write.documentName))].sort()) {
          const document = await commit.residentDocument(name);
          if (document) {
            await lockDocument(document);
            residents.set(name, document);
          }
          commit.validateResident?.(name, document);
        }
        return await commitLockedStagedWrites(commit, lockDocument, residents, reserved);
      } finally {
        for (const release of releases.reverse()) release();
      }
    });

  const linkRewriteOf = (commit: StagedWritesCommit): RewrittenPageLinks | undefined => {
    if (commit.linkRewrite === undefined) return undefined;
    const { rewritten, moved = [] } = commit.linkRewrite;
    const lineageOf = (documentName: DocumentPath) =>
      commit.catalog?.lineage.get(documentName) ?? registry.lookupForLoad(documentName);
    return {
      rewritten: rewritten.flatMap(({ documentName, markdown, baseVersion }) => {
        const lineage = lineageOf(documentName);
        if (lineage === undefined) return [];
        const indexedThrough = baseVersion?.epoch === lineage.epoch ? baseVersion.seq : undefined;
        return [{ docId: lineage.id, epoch: lineage.epoch, markdown, indexedThrough }];
      }),
      moved: moved.flatMap((documentName) => lineageOf(documentName)?.id ?? []),
    };
  };

  const commitLockedStagedWrites = async (
    commit: StagedWritesCommit,
    lockDocument: (document: Y.Doc) => Promise<void>,
    residents: ReadonlyMap<DocumentPath, Y.Doc>,
    reserved: ReadonlySet<StagedResidentWriter>,
  ): Promise<StagedWritesOutcome> => {
    if (commit.writes.length > 0 || commit.catalog !== undefined)
      assertBrainMutationAuthority(commit.authority);
    if (commit.writes.length > 0) db.capacity.assertGrowthAllowed('exec-commit');
    const { actor, session, summary, onBehalfOf, writer } = commit.attribution;
    const command = fingerprintCommand(commit.command, commit.stdinDigest);
    const duplicate =
      commit.duplicateSince === undefined
        ? undefined
        : {
            session,
            principal: onBehalfOf ?? actor,
            since: commit.duplicateSince,
            hash: command.hash,
          };
    if (duplicate !== undefined) {
      const earlier = await db.transaction((tx) => readCommittedCommand(tx, duplicate), {
        mode: 'deferred',
      });
      if (earlier) return { kind: 'duplicate', duplicateOf: earlier };
    }
    const timestamp = Date.now();
    const inputs: AppendInput[] = commit.writes.map(({ documentName, update }) => {
      const lineage =
        commit.catalog?.lineage.get(documentName) ?? registry.lookupForLoad(documentName);
      if (!lineage) {
        throw new AgentWriteRefusedError(
          'document-not-registered',
          `cannot commit a staged write: ${documentName} is absent from the registry`,
        );
      }
      return {
        epoch: lineage.epoch,
        bytes: update,
        command,
        metadata: {
          actor,
          session,
          onBehalfOf: onBehalfOf ?? null,
          ...(writer === undefined ? {} : { writer }),
          workspace: write.brainId,
          doc: lineage.id,
          timestamp,
          summary,
        },
      };
    });
    const linkRewrite = linkRewriteOf(commit);
    const expected: ExpectedHead[] = (commit.expectedHeads ?? []).map(({ name, version }) => {
      const lineage = registry.lookupForLoad(name);
      if (!lineage || lineage.epoch !== version.epoch) throw new StaleStagedWriteError();
      return { doc: lineage.id, epoch: version.epoch, seq: version.seq };
    });
    const prepared = new Map<
      StagedResidentWriter,
      { lineage: DocumentLineage; snapshot: Y.Snapshot }
    >();
    for (const [index, { documentName, residentWriter }] of commit.writes.entries()) {
      const input = inputs[index];
      if (
        !input ||
        !residentWriter ||
        !reserved.has(residentWriter) ||
        prepared.has(residentWriter) ||
        residents.get(documentName) !== residentWriter.document ||
        residentWriter.epoch !== input.epoch
      )
        continue;
      const lineage = { id: input.metadata.doc, epoch: input.epoch };
      if (!replaysInto(residentWriter.document, lineage)) continue;
      const snapshot = await prepareResidentWriter(residentWriter, lineage);
      if (!targetsStillPresent(residentWriter.document, input.bytes))
        throw new StagedTargetChangedError(documentName);
      prepared.set(residentWriter, { lineage, snapshot });
    }
    for (const writer of prepared.keys()) {
      if ((await commit.residentDocument(writer.documentName)) !== writer.document)
        throw new StagedPublicationUnsettledError();
    }
    for (const [writer, { lineage, snapshot }] of prepared) {
      if (
        !replaysInto(writer.document, lineage) ||
        !Y.equalSnapshots(Y.snapshot(writer.document), snapshot)
      )
        throw new StagedPublicationUnsettledError();
    }
    let results: Awaited<ReturnType<UpdateAppender['appendAtomic']>>;
    try {
      results = await write.appender.appendAtomic(
        inputs,
        duplicate,
        commit.catalog === undefined && commit.authority === undefined
          ? undefined
          : (conn) => {
              assertBrainMutationAuthority(commit.authority);
              commit.catalog?.sql(conn);
            },
        expected,
        commit.catalog?.complete === undefined && linkRewrite === undefined
          ? undefined
          : (conn) => {
              commit.catalog?.complete?.(conn);
              if (linkRewrite !== undefined) writeRewrittenPageLinks(conn, linkRewrite, db.now());
            },
      );
    } catch (err) {
      if (err instanceof DuplicateCommandError) {
        return { kind: 'duplicate', duplicateOf: err.duplicateOf };
      }
      throw err;
    }
    for (const result of results) {
      if (result.lastSeq !== null)
        settlement?.appended({ id: result.doc, epoch: result.epoch }, result.lastSeq, undefined);
      onAppended?.(result.doc, result.epoch, result.rows, result.bytes);
    }
    const committed = commit.writes.flatMap(({ documentName }, index) => {
      const input = inputs[index];
      const seq = results.find(
        (result) => result.doc === input?.metadata.doc && result.epoch === input.epoch,
      )?.lastSeq;
      return input && seq != null ? [{ documentName, version: { epoch: input.epoch, seq } }] : [];
    });

    const unsettled: UnsettledResident[] = [];
    const notReplayed: DocumentPath[] = [];
    const skipReplay = (documentName: DocumentPath, lineage: DocumentLineage): void => {
      notReplayed.push(documentName);
      settlement?.failed(undefined, lineage, 'committed-replay-skipped');
    };
    for (const [
      index,
      { documentName, update, flash, residentWriter },
    ] of commit.writes.entries()) {
      const input = inputs[index];
      const lineage: DocumentLineage | undefined = input && {
        id: input.metadata.doc,
        epoch: input.epoch,
      };
      const seq = committed.find((entry) => entry.documentName === documentName)?.version.seq;
      let document = residents.get(documentName);
      let captured = false;
      try {
        const loadResident = async () => {
          const current = await commit.residentDocument(documentName);
          if (current !== undefined) await lockDocument(current);
          document = current;
          return current;
        };
        const resident = await loadResident();
        if (!resident || !input || !lineage) {
          if (lineage) settlement?.failed(undefined, lineage, 'committed-replay-skipped');
          continue;
        }
        if (!replaysInto(resident, lineage)) {
          skipReplay(documentName, lineage);
          continue;
        }
        let replayed = false;
        const publish = async (
          resident: Y.Doc,
          origin?: StagedWriterPublication['origin'],
        ): Promise<boolean> => {
          const derived = await captureWindows.bracket(resident, async () => {
            if (!replaysInto(resident, lineage)) return undefined;
            const apply =
              origin !== undefined || residentWriter === undefined
                ? write.stagedWritePublisher?.(
                    resident,
                    documentName,
                    origin === undefined ? undefined : { origin },
                  )
                : undefined;
            if (origin !== undefined && apply === undefined) return undefined;
            replayed = true;
            return apply === undefined
              ? applyCommittedUpdate(resident, update, flash)
              : apply(update, flash);
          });
          if (derived === undefined) return false;
          if (seq !== undefined) settlement?.represented(resident, lineage, seq);
          if (derived !== null) {
            const result = await write.appender.append(
              { ...input, bytes: derived, metadata: { ...input.metadata, timestamp: Date.now() } },
              'fail-fast',
            );
            if (result.lastSeq !== null) settlement?.appended(lineage, result.lastSeq, resident);
            onAppended?.(lineage.id, lineage.epoch, result.rows, result.bytes);
          }
          return true;
        };
        const proof = residentWriter === undefined ? undefined : prepared.get(residentWriter);
        let fallbackResident: Y.Doc | undefined = resident;
        if (
          seq !== undefined &&
          residentWriter !== undefined &&
          residentWriter.document === resident &&
          proof !== undefined &&
          proof.lineage.id === lineage.id &&
          proof.lineage.epoch === lineage.epoch &&
          Y.equalSnapshots(Y.snapshot(resident), proof.snapshot)
        ) {
          try {
            captured = await residentWriter.publish((origin) =>
              Y.equalSnapshots(Y.snapshot(resident), proof.snapshot)
                ? publish(resident, origin)
                : Promise.resolve(false),
            );
          } catch (error) {
            if (replayed || !(error instanceof DocumentClosingError)) throw error;
            log.warn(
              { err: dbErrorFields(error), documentName },
              'the staged writer closed before live capture; replaying the committed write',
            );
          }
          if (!replayed) fallbackResident = await loadResident();
        }
        if (!replayed && (!fallbackResident || !(await publish(fallbackResident))))
          skipReplay(documentName, lineage);
      } catch (err) {
        if (lineage) settlement?.failed(document, lineage, 'committed-replay-failed');
        log.warn(
          { err: dbErrorFields(err), documentName },
          'committed staged write did not settle on the resident document; it must reload from the ledger',
        );
        unsettled.push(
          lifetimes && input
            ? { name: documentName, docId: input.metadata.doc, epoch: input.epoch }
            : documentName,
        );
      } finally {
        if (seq !== undefined && !captured && commit.onUncaptured !== undefined) {
          try {
            commit.onUncaptured(documentName, document);
          } catch (error) {
            log.warn(
              { err: dbErrorFields(error), documentName },
              'could not mark a committed staged write as uncaptured',
            );
          }
        }
      }
    }
    return lifetimes === undefined
      ? { kind: 'committed', committed, unsettled }
      : { kind: 'committed', committed, unsettled, notReplayed };
  };

  const captureUndoWriteToLog = async (undoWrite: UndoDirectWrite): Promise<boolean> => {
    const refused = 'cannot append undo';
    const lineage =
      lifetimes === undefined
        ? registry.lookupForLoad(undoWrite.documentName)
        : await writableLineage(lifetimes, undoWrite.document, undoWrite.documentName, refused);
    if (!lineage) {
      throw new AgentWriteRefusedError(
        'document-not-registered',
        `cannot append undo: ${undoWrite.documentName} is absent from the registry`,
      );
    }
    settlement?.assertResidentLineage(undoWrite.document, lineage);
    if (write.appender.isRefusing(lineage.id, lineage.epoch)) {
      throw new SegmentRefusedError(lineage.id, lineage.epoch);
    }
    db.capacity.assertGrowthAllowed('undo-write');
    const { actor, session, summary, onBehalfOf, writer } = undoWrite.attribution;
    let mutated = false;
    let captured: Awaited<ReturnType<typeof captureUndoWrite>>;
    try {
      captured = await captureWindows.bracket(undoWrite.document, () =>
        captureUndoWrite(
          {
            appender: write.appender,
            authority: undoWrite.authority,
            doc: undoWrite.document,
            epoch: lineage.epoch,
            attribution: {
              actor,
              session,
              onBehalfOf: onBehalfOf ?? null,
              ...(writer === undefined ? {} : { writer }),
              workspace: write.brainId,
              doc: lineage.id,
              summary,
            },
            ...writeGuard(undoWrite.document, undoWrite.documentName, lineage, refused),
          },
          () =>
            captureWindows.hold(undoWrite.document, () => {
              mutated = true;
              return undoWrite.transact();
            }),
        ),
      );
    } catch (error) {
      if (mutated) settlement?.failed(undoWrite.document, lineage, 'resident-write-unsettled');
      throw cleanRefusal(error, mutated, undoWrite.documentName, refused);
    }
    const { undone, append, failure } = captured;
    if (append?.lastSeq != null) settlement?.appended(lineage, append.lastSeq, undoWrite.document);
    if (append) onAppended?.(lineage.id, lineage.epoch, append.rows, append.bytes);
    if (failure) throw failure.error;
    return undone;
  };

  const drain = async (
    timeoutMs: number,
    options: { readonly stop?: boolean; readonly cacheTimeoutMs?: number } = {},
  ): Promise<boolean> => {
    const deadline =
      Date.now() + Math.min(timeoutMs, options.cacheTimeoutMs ?? Number.POSITIVE_INFINITY);
    await write.appender.drain(timeoutMs, options);
    return (await headMirror?.flushAll(Math.max(0, deadline - Date.now()), options)) ?? true;
  };

  const reconcileStoredHeads = headMirror
    ? async (signal: AbortSignal): Promise<void> => {
        for (let attempt = 0; ; attempt += 1) {
          const summary = await sweepHeadMirror({
            db,
            brainId: registry.brainId,
            projector: headMirror,
            signal,
            ...(options.headMirrorSweepConcurrency === undefined
              ? {}
              : { concurrency: options.headMirrorSweepConcurrency }),
            ...(options.yieldToWrites === undefined
              ? {}
              : { yieldToWrites: options.yieldToWrites }),
          });
          if (!summary.staleSetUnavailable) return;
          if (attempt >= STALE_SET_RETRY_DELAYS_MS.length) return;
          if (!(await delayUnlessAborted(STALE_SET_RETRY_DELAYS_MS[attempt] ?? 0, signal))) return;
        }
      }
    : undefined;

  const publishCommittedRevision: SqlitePersistence['publishCommittedRevision'] = async (
    document,
    documentName,
    version,
    publication = {},
  ) => {
    if (isSystemDoc(documentName)) throw new Error('Not a content document');
    const lineage = registry.lookupForLoad(documentName);
    if (
      !lineage ||
      lineage.epoch !== version.epoch ||
      document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) !== lineage.epoch ||
      document.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY) !== lineage.id
    ) {
      throw new Error('Committed publication targets a different document lineage');
    }
    const snapshot = new Y.Doc();
    try {
      let published: Promise<Uint8Array | null> | undefined;
      await db.transaction((tx) => {
        if (!write.fence) throw new Error('Committed publication requires a writer fence');
        write.fence.assertFenceTokenSync(tx);
        if (
          !Number.isSafeInteger(version.seq) ||
          version.seq < 0 ||
          (version.seq > 0 &&
            !tx.query(
              `SELECT 1 FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?
           UNION ALL SELECT 1 FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq = ? LIMIT 1`,
              [lineage.id, lineage.epoch, version.seq, lineage.id, lineage.epoch, version.seq],
            ).rows[0])
        )
          throw new Error('Publication revision is not committed');
        const current = tx.query<{ current_epoch: string; deleted_at: number | null }>(
          'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ?',
          [lineage.id],
        ).rows[0];
        if (!current || current.deleted_at !== null || current.current_epoch !== lineage.epoch)
          throw new Error('Committed publication targets a different document lineage');
        replayDocStateInTransaction(tx, snapshot, lineage.id, lineage.epoch, version.seq);
        const update = Y.encodeStateAsUpdate(snapshot);
        const applyUpdate = publication.applyUpdate ?? applyCommittedUpdate;
        const apply = () => applyUpdate(document, update);
        published = captureWindows.bracket(document, async () =>
          publication.observe === undefined ? apply() : publication.observe(apply),
        );
      });
      if (!published) throw new Error('Committed publication did not run');
      let derived: Uint8Array | null;
      try {
        derived = await published;
      } catch (error) {
        settlement?.failed(document, lineage, 'committed-replay-failed');
        throw error;
      }
      settlement?.represented(document, lineage, version.seq);
      if (derived === null) return;
      const result = await write.appender.append(
        {
          epoch: lineage.epoch,
          bytes: derived,
          metadata: {
            actor: RESIDUAL_ACTOR,
            session: RESIDUAL_DERIVE_SESSION,
            onBehalfOf: null,
            writer: SYSTEM_ACTOR,
            workspace: write.brainId,
            doc: lineage.id,
            timestamp: Date.now(),
            summary: undefined,
          },
        },
        'fail-fast',
      );
      if (result.lastSeq !== null) settlement?.appended(lineage, result.lastSeq, document);
      onAppended?.(lineage.id, lineage.epoch, result.rows, result.bytes);
    } finally {
      snapshot.destroy();
    }
  };

  const settleDocument = async (
    lineage: DocumentLineage,
    timeoutMs: number,
    settleOptions: { readonly retryParked?: boolean; readonly cacheTimeoutMs?: number } = {},
  ): Promise<boolean> => {
    const deadline =
      Date.now() + Math.min(timeoutMs, settleOptions.cacheTimeoutMs ?? Number.POSITIVE_INFINITY);
    const settled = await write.appender.settleSegment(
      lineage.id,
      lineage.epoch,
      timeoutMs,
      settleOptions,
    );
    const remaining = deadline - Date.now();
    if (!headMirror || remaining <= 0) return settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flushed = await Promise.race([
      headMirror.flush(lineage.id).then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return settled && flushed;
  };

  const replayLive = async (
    lineage: DocumentLineage,
  ): Promise<{ readonly doc: Y.Doc; readonly seq: number } | undefined> => {
    const doc = new Y.Doc();
    const replayed = await db.transaction(
      (tx) => {
        const row = tx.query<{ current_epoch: string; deleted_at: number | null }>(
          'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ?',
          [lineage.id],
        ).rows[0];
        if (!row || row.deleted_at !== null || row.current_epoch !== lineage.epoch)
          return undefined;
        return replayDocStateInTransaction(tx, doc, lineage.id, lineage.epoch);
      },
      { mode: 'deferred' },
    );
    if (!replayed) {
      doc.destroy();
      return undefined;
    }
    classifyPendingStructs(doc);
    applyEpochCarrier(doc, lineage);
    return { doc, seq: replayed.seq };
  };

  const reconcileResident = async (
    document: Y.Doc,
    lineage: DocumentLineage,
    options: { readonly applyDurable: boolean },
  ): Promise<ResidentReconciliation> => {
    if (
      !(await write.appender.settleSegment(lineage.id, lineage.epoch, SEGMENT_SETTLE_MS, {
        retryParked: true,
      }))
    )
      return { ok: false, reason: 'segment-refusing' };
    const durable = await replayLive(lineage);
    if (!durable) return { ok: false, reason: 'lineage-changed' };
    try {
      if (sameDocumentState(document, durable.doc)) return { ok: true, seq: durable.seq };
      const residentOnly = Y.encodeStateAsUpdate(document, Y.encodeStateVector(durable.doc));
      if (!decodedUpdateIsRepresented(durable.doc, Y.decodeUpdate(residentOnly))) {
        let appended: AppendResult;
        try {
          appended = await write.appender.append(
            {
              epoch: lineage.epoch,
              bytes: residentOnly,
              metadata: {
                actor: RESIDUAL_ACTOR,
                session: RECONCILE_SESSION,
                onBehalfOf: null,
                writer: SYSTEM_ACTOR,
                workspace: write.brainId,
                doc: lineage.id,
                timestamp: Date.now(),
                summary: undefined,
              },
            },
            'fail-fast',
          );
        } catch (error) {
          if (error instanceof StaleLineageAppendError)
            return { ok: false, reason: 'lineage-changed' };
          throw error;
        }
        if (appended.lastSeq !== null) settlement?.appended(lineage, appended.lastSeq, document);
        onAppended?.(lineage.id, lineage.epoch, appended.rows, appended.bytes);
      }
      if (options.applyDurable) {
        const durableOnly = Y.encodeStateAsUpdate(durable.doc, Y.encodeStateVector(document));
        Y.applyUpdate(document, durableOnly, CLOUD_LOAD_ORIGIN);
      }
    } finally {
      durable.doc.destroy();
    }
    if (!(await write.appender.settleSegment(lineage.id, lineage.epoch, SEGMENT_SETTLE_MS)))
      return { ok: false, reason: 'segment-refusing' };
    const proven = await replayLive(lineage);
    if (!proven) return { ok: false, reason: 'lineage-changed' };
    try {
      return sameDocumentState(document, proven.doc)
        ? { ok: true, seq: proven.seq }
        : { ok: false, reason: 'unproven' };
    } finally {
      proven.doc.destroy();
    }
  };

  return {
    seedStrategy: 'store-binary-is-identity',
    extension,
    ...(socketWriteAdmission?.prepare === undefined
      ? {}
      : { admitSync: socketWriteAdmission.prepare }),
    readStoredHead,
    readStoredStateSize,
    ...(guardOpen === undefined ? {} : { guardOpen }),
    readStoredHeads,
    readStoredHeadsMentioning: readStoredHeads.mentioning,
    readStoredHeadsCapped: readStoredHeads.capped,
    readMirroredHead,
    mirroredHeadsMentioning,
    linkRenameWindows: renameWindows,
    statStoredHeads,
    replayStoredState,
    recentlyWrittenDocs,
    findCommittedCommand,
    captureAgentWrite: captureAgentWriteToLog,
    ...(write.pageGrowthLimit === undefined ? {} : { pageGrowthLimit: write.pageGrowthLimit }),
    commitStagedWrites,
    unwrittenEmptyPageSeed: (documentName) => {
      const lineage = registry.lookupForLoad(documentName);
      return lineage && write.appender.heldSeed(lineage.id, lineage.epoch);
    },
    captureUndoWrite: captureUndoWriteToLog,
    drain,
    reconcileStoredHeads,
    publishCommittedRevision,
    ...(lifetimes === undefined
      ? {}
      : {
          residentLifetimes: {
            binding: lifetimes.binding,
            isRetired: lifetimes.isRetired,
            retire: lifetimes.retire,
          },
        }),
    attachSettlement: (sink) => {
      settlement = sink;
      return () => {
        if (settlement === sink) settlement = undefined;
      };
    },
    settleDocument,
    segmentRefusing: (lineage) => write.appender.isRefusing(lineage.id, lineage.epoch),
    segmentRefusalCause: (lineage) => write.appender.refusalCause(lineage.id, lineage.epoch),
    onWriteRefusal: (listener) => {
      refusalListeners.add(listener);
      return () => {
        refusalListeners.delete(listener);
      };
    },
    reconcileResident,
  };
}
