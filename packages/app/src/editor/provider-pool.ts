import type {
  HocuspocusProvider,
  onMessageParameters,
  onStatelessParameters,
} from '@hocuspocus/provider';
import {
  addsBlankLines,
  composeWithSourceHead,
  fnv1aDigest,
  normalizeBridge,
} from '@inkeep/openknowledge-core/bridge';
import { cloudBrainStorageKey } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  BRAIN_STORAGE_FULL_REASON,
  CLOUD_REQUEST_MAX_BYTES,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { MESSAGE_TOO_BIG_CLOSE_CODE } from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  documentSavesRefusedNotice,
  SAVES_REFUSED_STORAGE_FULL_REASON,
} from '@inkeep/openknowledge-core/document-save-notices';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { equalFlat } from 'lib0/array';
import * as Y from 'yjs';
import {
  type DocumentEditorKind,
  snapshotDocumentEditorKind,
} from '../components/document-editor-kind';
import { forgetMovedArrivalPage } from '../lib/arrival-editor-focus';
import { buildAuthToken } from '../lib/auth-token';
import { type BrainAccess, getBrowserBrainAccess, isCloudHost } from '../lib/brain-capabilities';
import { brainDirectoryScope } from '../lib/brain-directory-scope';
import { getBrainScopeSignal } from '../lib/brain-scope';
import { checkBeforeDeviceHome, hasReachedDeviceHome } from '../lib/brain-session-ended';
import {
  clearDocRefusedForStorage,
  isDocRefusedForStorage,
  markDocRefusedForStorage,
} from '../lib/brain-storage-store';
import { canListStoredDatabases, deleteStoredDatabase } from '../lib/browser-storage/indexed-db';
import { localItem, type StoredItem } from '../lib/browser-storage/web-storage';
import type { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import {
  type CollaborationSession,
  isPhysicalCollaborationClose,
} from '../lib/collaboration-session';
import { notifyConnectionRecovered } from '../lib/connectivity-retry';
import { DeviceReplayPending } from '../lib/device-save-failure';
import type { HeldNewPage, HeldNewPages } from '../lib/held-new-pages';
import {
  createCollaborationProvider,
  destroyCollaborationProvider,
  type ManagedCollaborationProvider,
  manageCollaborationProvider,
} from '../lib/managed-collaboration-provider';
import type { NewPageCreateKey } from '../lib/new-page-create';
import { notePageCreateSettled } from '../lib/page-create-refusals';
import { readNumericOverride } from '../lib/perf/env-override';
import { mark } from '../lib/perf/mark';
import { emitColdMountChild } from '../lib/perf/otel-spans';
import type { UnsavedWorkReport, UnsavedWorkSourceKind } from '../lib/unsaved-work';
import {
  clearAccountBoundCopy,
  readAccountBoundState,
  writeAccountBoundCopy,
} from './account-bound-copy-io';
import { reconcileCacheLoadsThroughSync } from './cache-load-sync';
import {
  ClientPersistenceClosedByBrowserError,
  ClientPersistenceLineageMismatchError,
  type ClientPersistenceProvider,
  captureStateVector,
  clientPersistenceDbName,
  computeUnsyncedUpdate,
  createClientPersistence,
  documentContentHash,
  listDocumentCopyNames,
  mergeStateVectors,
  type PeekStoredLineageEpochArgs,
  peekStoredLineageEpoch,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { hasDocumentEditAccess } from './document-access';
import { parseDocumentAuthRejection } from './document-auth-rejection';
import { SyncNotTextError, SyncPageOpenError, SyncPageSizeError } from './document-refusals';
import {
  dismissAllDocumentSaveNotices,
  dismissDocumentSaveNotice,
  showDocumentSaveNotice,
} from './document-save-notices';
import type { EditorTeardownCause } from './editor-teardown';
import { documentLineageId } from './extensions/doc-context';
import { sharedExtensions } from './extensions/shared.ts';
import { resyncWhenDue } from './forced-resync';
import {
  clientsThatWrote,
  dropServerBlankBesideHeldText,
  HELD_PAGE_MOVE_ORIGIN,
  HELD_PAGE_RESTORE_ORIGIN,
} from './held-page-first-sync';
import { isSystemDoc } from './is-system-doc';
import { getMountId } from './mount-id-registry';
import { setupObservers } from './observers';
import {
  getPageListCache,
  type PageListRefresh,
  pageListRefreshGeneration,
  subscribePageListRefreshes,
} from './page-list-cache';
import {
  dropPendingDocumentRecord,
  movePendingDocumentRecord,
  type PendingDocumentDiagnostic,
  PendingDocumentSync,
  pendingDocumentsRecord,
  savedMarkersRecord,
} from './pending-document-sync';
import {
  announceDraftChange,
  beginPendingDraftDiscard,
  beginPendingDraftMove,
  draftChangesDecidedByPendingMoves,
  draftsHeldByPendingMoves,
  draftsLeftByPendingMoves,
  finishPendingDraftDiscard,
  finishPendingDraftMove,
  notePendingDraftCopied,
  type PendingDraftChange,
  PendingDraftCopyKeptError,
  type PendingDraftMove,
  type PendingDraftScope,
  pendingDocumentsOfDrafts,
  recordsPendingDraftMoves,
  settlePendingDraftMoves,
  watchAnnouncedDraftChanges,
  watchPendingDraftMoves,
  withPendingDrafts,
} from './pending-draft-moves';
import { markReadOnlyDocumentProvider, type ReadOnlyDocument } from './read-only-document';
import {
  type HeldPageResume,
  isServerSnapshot,
  type RecoveredEdit,
  type RecoveredEditReason,
  RecoveryPreservationError,
  type RecoveryScope,
  type ResumableHeldPageCopy,
  readRecoveredEdits,
  readStoredDocument,
  removeRecoveredEdit,
  resumableHeldPages,
} from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import {
  captureRenamedEdits,
  captureReplacedLineage,
  captureRestartEdits,
  DocumentDeletionReceipts,
  everyEditedFormHasText,
  hasUnsentDocumentContent,
  liveDeletedShownText,
  markdownForms,
  preserveDocument,
  preserveReplacedLineage,
  type RecoveryCopySelection,
  type ReplacedLineage,
  selectionFromDelta,
} from './recovered-edits-preservation';
import {
  type RecoveryDocumentCreation,
  registerRecoveryBrain,
  setRecoveryDocumentCreation,
} from './recovered-edits-save';
import { clearRecoveryFailure, noteEditsBeingKept } from './recovery-failure';
import {
  consumeReplayOutboxEntry,
  listReplayOutboxNames,
  type ReplayOutboxEntry,
  type ReplayOutboxKey,
  ReplayOutboxTimeoutError,
  readReplayOutboxEntry,
  returnReplayOutboxEntry,
  sameReplayLineage,
  writeReplayOutboxEntry,
} from './replay-outbox';
import {
  encodeSyncStep2Frame,
  readServerSnapshot,
  readServerStateVector,
  readServerSyncUpdate,
} from './server-sync-update';
import {
  BridgeSetupError,
  type CollaborationError,
  forgetLocalCopy,
  invalidateSyncPromise,
  markAwaitingCreate,
  registerLocalCopy,
  rejectSyncPromise,
  retireSyncPromise,
  SyncAccessError,
  trackSyncFailure,
  unmarkAwaitingCreate,
} from './sync-promise';

export const TAB_REPLAY_ORIGIN = Object.freeze({ kind: 'tab-replay' } as const);

function isLocalDocumentEdit(origin: unknown, transaction: Y.Transaction): boolean {
  if (!transaction.local && origin !== TAB_REPLAY_ORIGIN) return false;
  const agentFlash = transaction.doc.share.get('agent-flash');
  const changedTypes = [...transaction.changedParentTypes.keys()];
  return changedTypes.length === 0 || changedTypes.some((type) => type !== agentFlash);
}

export interface UncommittedDocDiagnostic {
  readonly docName: string;
  readonly pending: PendingDocumentDiagnostic | null;
  readonly open: boolean;
  readonly attached: boolean;
  readonly unsyncedChanges: number;
  readonly uncommittedEdits: boolean;
  readonly buffered: boolean;
}

interface BufferedReplayUpdate {
  readonly delta: Uint8Array;
  readonly fullState: Uint8Array | null;
  readonly branch: string;
  durable: boolean;
  requireSameLineage?: boolean;
}

export type SyncState = 'connecting' | 'synced' | 'disconnected' | 'suspended';
export type ServerRestartRecoveryState =
  | { kind: 'idle' }
  | {
      kind: 'recovering';
      phase: 'clearing-local-cache' | 'reconnecting';
      docNames: readonly string[];
      failedDocNames: readonly string[];
      startedAt: number;
      clearFailureReason?: 'clear-data-failed' | 'clear-data-timeout';
    }
  | {
      kind: 'failed';
      reason: 'clear-data-failed' | 'clear-data-timeout';
      docNames: readonly string[];
      failedDocNames: readonly string[];
      startedAt: number;
    };

const IDLE_SERVER_RESTART_RECOVERY: ServerRestartRecoveryState = Object.freeze({ kind: 'idle' });

const SERVER_DRIVEN_CLOSE_REAUTH_CEILING = 5;

const STORAGE_FULL_RETRY_MS = 60_000;
const SAVES_REFUSED_RETRY_MS = 5_000;
const SAVES_REFUSED_RETRY_CEILING_MS = 60_000;
const HELD_COPY_REMOVAL_RETRY_MS = 1_000;
const HELD_COPY_REMOVAL_RETRY_CEILING_MS = 60_000;

const FORCED_CLOSE_CODE = 4408;
const FORCED_CLOSE_REASON = 'forced';

const PERMANENT_LIVE_EDIT_REFUSALS: ReadonlySet<string> = new Set([
  COLLABORATION_REJECTION.documentOpenTooLarge,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
]);

interface PoolEntryBase {
  collaborationError?: CollaborationError;
  backgroundOnly?: boolean;
  provider: HocuspocusProvider;
  docName: string;
  lastAccessedAt: number;
  poolEventId: string;
  syncState: SyncState;
  hasSynced: boolean;
  bridgeSetupFailed: boolean;
  lastServerSyncedSV: Uint8Array | null;
  lastDiskAckedSV: Uint8Array | null;
  lineageEpochRecordAtOpen: string | null;
  pendingBrainCopy: boolean;
  persistenceBranch: string;
  localLoadedSnapshot?: Y.Snapshot | null;
  editorKind?: DocumentEditorKind;
  editorKindScope?: string;
}

interface ClockRange {
  readonly client: number;
  readonly start: number;
  readonly end: number;
}

interface ActivePoolEntry extends PoolEntryBase {
  kind: 'active';
  onRedirectUnavailable?: () => void;
  serverSnapshot?: Uint8Array;
  serverSnapshotWrite?: Promise<void>;
  serverContentHash?: Promise<string>;
  replacedLineage?: ReplacedLineage;
  serverHeldClocks?: Map<number, number>;
  deletionReceipts?: DocumentDeletionReceipts;
  persistence: ClientPersistenceProvider | null;
  observerCleanup: (() => void) | null;
  observerFireCounterCleanup: (() => void) | null;
  pendingRecycleTimer: ReturnType<typeof setTimeout> | null;
  persistenceAttachTask?: Promise<void>;
  replayLookup?: ReturnType<typeof readReplayOutboxEntry>;
  replayAwaitingReceipt?: true;
  retryReplayLookup?: () => void;
  serverCopyStored?: boolean;
  serverDrivenCloseReauthInFlight: boolean;
  serverDrivenCloseReauthAttempts: number;
  serverDrivenCloseBackoffStartedAt?: number;
}

interface TearingDownPoolEntry extends PoolEntryBase {
  kind: 'tearing-down';
  persistence: null;
  observerCleanup: null;
  observerFireCounterCleanup: null;
  pendingRecycleTimer: null;
  serverDrivenCloseReauthInFlight: false;
  serverDrivenCloseReauthAttempts: 0;
}

type PoolEntry = ActivePoolEntry | TearingDownPoolEntry;

interface UnremovedCopy {
  readonly copy: RecoveredEdit;
  readonly errorName: string;
}

interface HeldPageCopies {
  kept: readonly RecoveredEdit[];
  final: readonly RecoveredEdit[] | null;
  writing: Promise<void>;
  queued: boolean;
  answered: boolean;
  released: HeldPageResume | null;
  stale: readonly UnremovedCopy[];
  readonly lock: string;
  unlock: (() => void) | null;
}

const HELD_PAGE_COPY_LOCK_PREFIX = 'ok-held-page-copy:';

export interface ResumedHeldPage {
  readonly docName: DocumentPath;
  readonly createKey: NewPageCreateKey;
}

export interface HeldPageResumeHost {
  readonly freeName: (docName: string) => DocumentPath;
  readonly keyStillRemembered: (keyFirstSentAt: number) => boolean;
  readonly resumed: (page: ResumedHeldPage) => void;
}

function newHeldPageCopies(lock: string): HeldPageCopies {
  return {
    kept: [],
    final: null,
    writing: Promise.resolve(),
    queued: false,
    answered: false,
    released: null,
    stale: [],
    lock,
    unlock: null,
  };
}

async function heldPageCopyLocks(): Promise<ReadonlySet<string>> {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) return new Set();
  const query = await locks.query().then(
    (snapshot) => snapshot,
    (error: unknown) => {
      console.warn('[Recovery] reading which new pages are still held failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    },
  );
  return new Set(
    (query?.held ?? []).flatMap((lock) => (lock.name === undefined ? [] : [lock.name])),
  );
}

interface AwaitingCreate {
  readonly holdId: string;
  create: 'sending' | 'refused';
  tabClosed: boolean;
  createKey: { readonly key: string; readonly firstSentAt: number; durable: boolean } | null;
  readonly copies: HeldPageCopies;
}

function heldPageResume(held: AwaitingCreate): HeldPageResume | undefined {
  if (held.create !== 'sending') return undefined;
  const create = held.copies.answered ? 'answered' : 'sending';
  return held.createKey === null
    ? { create, idempotencyKey: null, keyFirstSentAt: null }
    : { create, idempotencyKey: held.createKey.key, keyFirstSentAt: held.createKey.firstSentAt };
}

export type DraftChangedElsewhereHandler = (args: {
  fromDocName: string;
  toDocName: string | null;
  wasActive: boolean;
}) => void;

type RenameRedirectHandler = (args: {
  fromDocName: string;
  toDocName: string;
  hadOpenProvider: boolean;
  hadSynced: boolean;
}) => void;

type ObserverCounterMap = { providerObserverFires: Record<string, number> };
const counterGlobal = globalThis as unknown as { __okPerfCounters?: ObserverCounterMap };

type StoredCopyPreservation = 'preserved' | 'stored-copy-unreadable';

function stateVectorRanges(vector: ReadonlyMap<number, number>): ClockRange[] {
  return Array.from(vector, ([client, end]) => ({ client, start: 0, end }));
}

function updateRanges(structs: ReturnType<typeof Y.decodeUpdate>['structs']): ClockRange[] {
  return structs.flatMap((struct) =>
    struct instanceof Y.Skip
      ? []
      : [
          {
            client: struct.id.client,
            start: struct.id.clock,
            end: struct.id.clock + struct.length,
          },
        ],
  );
}

function advanceHeldClocks(clocks: Map<number, number>, ranges: readonly ClockRange[]): void {
  for (const range of ranges) {
    const held = clocks.get(range.client) ?? 0;
    if (range.start <= held) clocks.set(range.client, Math.max(held, range.end));
  }
}

function hasUnacknowledgedDiskEdits(
  entry: ActivePoolEntry,
  doc: Y.Doc = entry.provider.document,
): boolean {
  return (
    entry.lastDiskAckedSV !== null &&
    (Y.decodeStateVector(entry.lastDiskAckedSV).get(doc.clientID) ?? 0) <
      Y.getState(doc.store, doc.clientID)
  );
}

function unsentUpdateFrameBytes(entry: ActivePoolEntry): number {
  return encodeSyncStep2Frame(
    entry.provider.effectiveName,
    computeUnsyncedUpdate(entry.provider.document, recoveryCopySelection(entry).baseline),
  ).byteLength;
}

function recoveryCopySelection(entry: ActivePoolEntry): RecoveryCopySelection {
  return {
    baseline:
      entry.lastDiskAckedSV ??
      (entry.serverHeldClocks === undefined
        ? (entry.lastServerSyncedSV ??
          (entry.localLoadedSnapshot ? Y.encodeStateVector(entry.localLoadedSnapshot.sv) : null))
        : Y.encodeStateVector(entry.serverHeldClocks)),
    unsentDeletions: entry.deletionReceipts?.roots ?? new Set(),
  };
}

function localCopyLoadFailed(
  persistence: ClientPersistenceProvider | null | undefined,
): Promise<boolean> {
  if (persistence === null || persistence === undefined) return Promise.resolve(false);
  return persistence.whenSynced.then(
    () => false,
    () => true,
  );
}

function sameLineageEditorKind(
  pageDoc: Y.Doc | undefined,
  source: Y.Doc,
  editorKind: DocumentEditorKind | undefined,
): DocumentEditorKind | undefined {
  if (pageDoc === undefined) return undefined;
  const epoch = source.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' &&
    epoch.length > 0 &&
    epoch === pageDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY)
    ? editorKind
    : undefined;
}

function bumpObserverFire(docName: string): void {
  if (import.meta.env.PROD === true) return;
  let bag = counterGlobal.__okPerfCounters;
  if (!bag) {
    bag = { providerObserverFires: {} };
    counterGlobal.__okPerfCounters = bag;
  }
  bag.providerObserverFires[docName] = (bag.providerObserverFires[docName] ?? 0) + 1;
}

function clearObserverFireCounter(docName: string): void {
  if (import.meta.env.PROD === true) return;
  const bag = counterGlobal.__okPerfCounters;
  if (!bag) return;
  delete bag.providerObserverFires[docName];
}

function installProviderObserverCounter(doc: Y.Doc, docName: string): () => void {
  if (import.meta.env.PROD === true) return () => {};
  const handler = (_doc: Y.Doc, transactions: Y.Transaction[]) => {
    if (transactions.some((tx) => !tx.local)) bumpObserverFire(docName);
  };
  doc.on('afterAllTransactions', handler);
  return () => doc.off('afterAllTransactions', handler);
}

type PoolChangeCallback = () => void;

let editorSchema: ReturnType<typeof getSchema> | null = null;

function getEditorSchema(): ReturnType<typeof getSchema> {
  editorSchema ??= getSchema(sharedExtensions);
  return editorSchema;
}

const RECYCLE_DEBOUNCE_MS = 4_000;
const CLEAR_DATA_TIMEOUT_MS = 10_000;

export function hasMaterializedLocalContent(doc: Y.Doc): boolean {
  try {
    return doc.getText('source').length > 0 || doc.getXmlFragment('default').length > 0;
  } catch {
    return false;
  }
}

type ClientPersistenceFactory = typeof createClientPersistence;

type PeekStoredLineageEpoch = (args: PeekStoredLineageEpochArgs) => Promise<string | null>;

class ClientPersistenceClearTimeoutError extends Error {
  readonly docName: string;
  readonly timeoutMs: number;
  constructor(docName: string, timeoutMs: number) {
    super(`client persistence clearData timed out for ${docName} after ${timeoutMs}ms`);
    this.docName = docName;
    this.timeoutMs = timeoutMs;
    this.name = 'ClientPersistenceClearTimeoutError';
  }
}

class StoredEpochPeekTimeoutError extends Error {
  readonly docName: string;
  readonly timeoutMs: number;
  constructor(docName: string, timeoutMs: number) {
    super(`stored-state epoch peek timed out for ${docName} after ${timeoutMs}ms`);
    this.docName = docName;
    this.timeoutMs = timeoutMs;
    this.name = 'StoredEpochPeekTimeoutError';
  }
}

const DOC_LINEAGE_EPOCHS_BASE = 'doc-lineage-epochs-v1';

interface LineageRecord {
  readonly epoch: string;
  readonly documentId: string | null;
}

interface PoolStorage {
  readonly scope: ScopedStorageScope;
  readonly docLineageEpochs: StoredItem;
}

function poolStorageOf(scope: ScopedStorageScope | undefined): PoolStorage | undefined {
  if (scope === undefined) return undefined;
  const docLineageEpochs = localItem(DOC_LINEAGE_EPOCHS_BASE, scope);
  return docLineageEpochs === undefined ? undefined : { scope, docLineageEpochs };
}

export const FORCE_SYNC_INTERVAL_MS = 5_000;

const MAX_BUFFER_BYTES = readNumericOverride('MAX_BUFFER_BYTES', 1 * 1024 * 1024);

/**
 * Default pool capacity, coupled to `EditorActivityPool.tsx`'s `ACTIVITY_MOUNT_LIMIT` per
 * precedent #activity-suspense-use-promise(bounded-activity-mounts): this bounds warm providers, that one bounds Activity-mounted editor subtrees.
 * Moving either constant needs the other audited.
 */
export const MAX_POOL = readNumericOverride('MAX_POOL', 10);

export type HeldWriteAttempt = 'taken' | 'still-held';

export interface HeldWriteHandlers {
  readonly write: (provider: HocuspocusProvider) => HeldWriteAttempt;
  readonly pageClosed: () => void;
}

interface HeldWrite {
  readonly handlers: HeldWriteHandlers;
  readonly heldAt: number;
}

type HeldWriteEnd =
  | { readonly outcome: 'dispatched' | 'page-closed' | 'released' }
  | { readonly outcome: 'page-recycled'; readonly replacement: HocuspocusProvider };

function assertNeverHeldWriteEnd(end: never): never {
  throw new Error(`Unhandled held write end: ${JSON.stringify(end)}`);
}

function updateAlreadyIn(doc: Y.Doc, update: Uint8Array): boolean {
  const probe = new Y.Doc();
  try {
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateAsUpdate(probe);
    Y.applyUpdate(probe, update);
    const after = Y.encodeStateAsUpdate(probe);
    return before.length === after.length && before.every((byte, index) => byte === after[index]);
  } finally {
    probe.destroy();
  }
}

export class ProviderPool {
  private disposed = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  private readonly _entries = new Map<string, PoolEntry>();
  get entries(): ReadonlyMap<string, PoolEntry> {
    return this._entries;
  }
  get editorEntries(): ReadonlyMap<string, PoolEntry> {
    return new Map([...this._entries].filter(([, entry]) => !entry.backgroundOnly));
  }
  private lruOrder: string[] = [];
  private activeDocName: string | null = null;
  private visibleDocNames = new Set<string>();
  private readonly maxSize: number;
  readonly readOnlyDocument: ReadOnlyDocument | undefined;
  private readonly lifecycle: CollaborationLifecycle;
  readonly session: CollaborationSession;
  private readonly recycleDebounceMs: number;
  private readonly clearDataTimeoutMs: number;
  private readonly unsyncedWorkListeners = new Set<() => void>();
  private readonly commitListeners = new Set<(docName: string) => void>();
  private readonly writesAwaitingServer = new Map<HocuspocusProvider, Map<object, HeldWrite>>();
  private readonly disposeListeners = new Set<() => void>();
  private readonly restartRecoveryStartListeners = new Set<(docNames: readonly string[]) => void>();
  private readonly homeDepartures = new Set<AbortSignal>();
  private readonly departuresWithoutLocalSave = new WeakSet<ActivePoolEntry>();
  private readonly providersReplaying = new Set<HocuspocusProvider>();
  private readonly replaysThatCanChangeDocument = new Set<HocuspocusProvider>();
  private onChange: PoolChangeCallback | null = null;
  private readonly unregisterRecoveryBrain: () => void;
  private readonly unsubscribePageList: () => void;
  private readonly lineageChangeGenerations = new Map<string, number>();
  private tabIdentity: { principalId: string; tabSessionId: string } | null = null;
  private serverRestartRecoveryState: ServerRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
  private cachedServerInstanceId: string | null = null;
  private pendingServerInstanceKnown: PromiseWithResolvers<string> | null = null;
  private recoveryMismatchStaleClaim: string | undefined;
  private readonly handledStaleClaims = new Set<string>();
  private readonly bufferedUpdates = new Map<string, BufferedReplayUpdate>();
  private readonly pendingClears = new Map<string, Promise<void>>();
  private readonly pendingRenames = new Map<string, Promise<void>>();
  private readonly pagesAwaitingCreate = new Map<string, AwaitingCreate>();
  private readonly pagesMovedAway = new Map<string, () => void>();
  private readonly pagesCreatedFromHold: HeldNewPage[] = [];
  private readonly copiesOfPagesBeingSaved = new Map<string, HeldPageCopies>();
  private draftChangesInFlight = 0;
  private readonly renameSources = new Map<string, string>();
  private readonly closingForRename = new Set<string>();
  private readonly renamedSourceServerHeld = new WeakMap<PoolEntry, Set<string>>();
  private readonly createdDocumentIds = new WeakMap<Y.Doc, string>();
  private readonly clearFailures = new Set<string>();
  private readonly persistenceFactory: ClientPersistenceFactory;
  private readonly peekStoredEpoch: PeekStoredLineageEpoch;

  private readonly storage: PoolStorage | undefined;

  private readonly storageNamespace: string | null;
  private readonly accountId: string | undefined;
  private onPrincipalMismatch: (() => void) | null = null;
  private onClientOutdated: (() => void) | null = null;
  private readonly accountMismatchProviders = new Set<HocuspocusProvider>();
  private readonly outdatedClientProviders = new Set<HocuspocusProvider>();
  private readonly redirectCounts = new WeakMap<PoolEntry, number>();
  private readonly pendingDocumentSync: PendingDocumentSync | null;
  private activityDocNames: ReadonlySet<string> | null = null;
  private offlineCacheDocName: string | null = null;
  private readonly unregisterPendingSyncLifecycle: (() => void) | undefined;
  private readonly managedProviders = new Map<HocuspocusProvider, ManagedCollaborationProvider>();
  private readonly stopWatchingDrafts: () => void;
  private readonly refreshEditAccess: () => Promise<BrainAccess>;
  private readonly isPendingBrain: (storageNamespace: string) => boolean;

  constructor(
    maxSize: number,
    options: {
      readOnlyDocument?: ReadOnlyDocument;
      recycleDebounceMs?: number;
      clearDataTimeoutMs?: number;
      storageScope?: ScopedStorageScope;
      storageNamespace?: string | null;
      accountId?: string;
      persistenceFactory?: ClientPersistenceFactory;
      peekStoredLineageEpoch?: PeekStoredLineageEpoch;
      session: CollaborationSession;
      backgroundSync?: boolean;
      refreshEditAccess?: () => Promise<BrainAccess>;
      isPendingBrain?: (storageNamespace: string) => boolean;
    },
  ) {
    this.maxSize = maxSize;
    this.isPendingBrain = options.isPendingBrain ?? (() => false);
    this.refreshEditAccess = options.refreshEditAccess ?? (async () => getBrowserBrainAccess());
    this.readOnlyDocument = options.readOnlyDocument;
    this.session = options.session;
    this.lifecycle = this.session.lifecycle;
    this.recycleDebounceMs = options?.recycleDebounceMs ?? RECYCLE_DEBOUNCE_MS;
    this.clearDataTimeoutMs = options?.clearDataTimeoutMs ?? CLEAR_DATA_TIMEOUT_MS;
    this.persistenceFactory = options?.persistenceFactory ?? createClientPersistence;
    this.peekStoredEpoch = options?.peekStoredLineageEpoch ?? peekStoredLineageEpoch;
    this.storage = poolStorageOf(options.storageScope);
    const storageNamespace = options?.storageNamespace ?? null;
    this.storageNamespace = storageNamespace;
    this.accountId = options?.accountId;
    if (this.accountId !== undefined && (!this.accountId || !storageNamespace)) {
      throw new Error('Account-bound persistence requires an account and brain namespace');
    }
    this.unregisterRecoveryBrain =
      this.readOnlyDocument === undefined ? registerRecoveryBrain(this.recoveryScope()) : () => {};
    if (this.readOnlyDocument === undefined)
      void readRecoveredEdits(this.recoveryScope())
        .then(async (edits) => [edits, await heldPageCopyLocks()] as const)
        .then(([edits, heldLocks]) => {
          const resumable =
            globalThis.navigator?.locks === undefined ? new Map() : resumableHeldPages(edits);
          for (const edit of edits)
            if (
              (edit.heldBy === undefined || !resumable.has(edit.heldBy)) &&
              (edit.heldBy === undefined || !heldLocks.has(edit.heldBy))
            )
              showRecoveredEdit(this.recoveryScope(), edit);
        })
        .catch((error: unknown) => console.warn('[Recovery] read failed', error));
    this.pendingDocumentSync = options?.backgroundSync
      ? new PendingDocumentSync({
          slot: () => {
            const storage = this.storage;
            if (storage === undefined || this.persistenceInstanceId() === null) return null;
            const branch = UNKNOWN_BRANCH_SENTINEL;
            const record = pendingDocumentsRecord(storage.scope, branch);
            return record === undefined
              ? null
              : { key: branch, record, savedMarkers: savedMarkersRecord(storage.scope, branch) };
          },
          entry: (docName) => {
            const entry = this._entries.get(docName);
            return entry?.kind === 'active' ? entry : undefined;
          },
          open: (docName) => {
            if (isSystemDoc(docName)) return null;
            if (this._entries.size >= this.effectiveCapacity() && !this.evictLru()) return null;
            const entry = this.prewarm(docName, true);
            return entry?.kind === 'active' ? entry : null;
          },
          isMounted: (docName) => !this.lifecycle.isSuspended && this.isShownInEditor(docName),
          isShown: (docName) => this.isShownInEditor(docName),
          blocked: (docName, entry) =>
            this.pagesAwaitingCreate.has(docName) ||
            this.draftChangesInFlight > 0 ||
            this.draftInUnsettledMove(docName) ||
            this.offlineCacheDocName !== null ||
            this.cachedServerInstanceId === null ||
            this.mismatchInFlight !== null ||
            (entry !== undefined &&
              (this.pendingClears.has(entry.docName) ||
                this.accountMismatchProviders.has(entry.provider) ||
                this.outdatedClientProviders.has(entry.provider))),
          connect: (entry) => {
            entry.observerCleanup?.();
            entry.observerCleanup = null;
            entry.syncState = 'connecting';
            this.session.attach(entry.provider);
            this.managedProviders.get(entry.provider)?.resume();
          },
          suspend: (entry) => {
            entry.syncState = 'suspended';
            this.managedProviders.get(entry.provider)?.suspend();
            this.notify();
          },
          release: (entry) => this.close(entry.docName),
          changed: () => this.emitUnsyncedWork(),
          isLocalEdit: isLocalDocumentEdit,
        })
      : null;
    this.settleInterruptedDraftMoves();
    this.stopWatchingDrafts = this.watchDraftsElsewhere();
    this.commitListeners.add((docName) => this.endCopiesOnceSaved(docName));
    this.unregisterPendingSyncLifecycle = this.pendingDocumentSync
      ? this.lifecycle.register({
          suspend: () => {},
          resume: () => this.pendingDocumentSync?.wake(),
        })
      : undefined;
    this.unsubscribePageList =
      this.readOnlyDocument === undefined
        ? subscribePageListRefreshes((refresh) => this.resolveEditorKinds(refresh))
        : () => {};
  }

  private resolveEditorKinds({ generation, snapshot: listing }: PageListRefresh): void {
    for (const [docName, recorded] of this.lineageChangeGenerations)
      if (recorded < generation) this.lineageChangeGenerations.delete(docName);
    for (const entry of this.entries.values()) {
      if (entry.kind !== 'active' || this.lineageChangeGenerations.has(entry.docName)) continue;
      const nextKind = snapshotDocumentEditorKind(listing, entry.docName);
      const nextScope = listing.scope ?? brainDirectoryScope();
      if (
        entry.editorKind !== undefined &&
        (entry.editorKindScope === undefined || entry.editorKindScope === nextScope)
      )
        continue;
      if (nextKind === undefined && entry.editorKindScope === nextScope) continue;
      entry.editorKind = nextKind;
      entry.editorKindScope = nextScope;
    }
  }

  private listingPostdatesLineage(entry: ActivePoolEntry): boolean {
    const listing = getPageListCache();
    if (listing === null || entry.editorKind === undefined) return false;
    if ((listing.scope ?? brainDirectoryScope()) !== entry.editorKindScope) return false;
    const listedKind = snapshotDocumentEditorKind(listing, entry.docName);
    return listedKind !== undefined && listedKind !== entry.editorKind;
  }

  setTabIdentity(identity: { principalId: string; tabSessionId: string }): void {
    if (this.accountId !== undefined && identity.principalId !== this.accountId) {
      throw new Error('Cannot change the account owning this provider pool');
    }
    this.tabIdentity = identity;
  }

  setExpectedServerInstanceId(id: string | null): void {
    const observed = id !== null && id.length > 0 ? id : null;
    const known =
      this.cachedServerInstanceId !== null && this.cachedServerInstanceId.length > 0
        ? this.cachedServerInstanceId
        : null;

    if (known !== null && observed === known) return;

    if (known !== null && observed !== null) dismissAllDocumentSaveNotices();

    if (this.accountId === undefined && known !== null && observed !== null) {
      this.handleServerInstanceMismatch(known);
      this.cachedServerInstanceId = observed;
      this.resolvePendingServerInstanceKnown(observed);
      return;
    }

    this.cachedServerInstanceId = id;
    if (observed === null) return;
    this.resolvePendingServerInstanceKnown(observed);
    this.attachDeferredPersistence(observed);
    this.pendingDocumentSync?.wake();
  }

  private resolvePendingServerInstanceKnown(id: string): void {
    if (this.pendingServerInstanceKnown === null) return;
    const pending = this.pendingServerInstanceKnown;
    this.pendingServerInstanceKnown = null;
    pending.resolve(id);
  }

  whenServerInstanceKnown(): Promise<string> {
    if (this.cachedServerInstanceId !== null && this.cachedServerInstanceId.length > 0) {
      return Promise.resolve(this.cachedServerInstanceId);
    }
    if (this.pendingServerInstanceKnown !== null) {
      return this.pendingServerInstanceKnown.promise;
    }
    this.pendingServerInstanceKnown = Promise.withResolvers<string>();
    return this.pendingServerInstanceKnown.promise;
  }

  private persistenceInstanceId(): string | null {
    const id = this.cachedServerInstanceId;
    if (id !== null && id.length > 0) return id;
    return this.accountId === undefined ? null : '';
  }

  private buildPersistence(
    storage: PoolStorage,
    serverInstanceId: string,
    docName: string,
    doc: Y.Doc,
    serverSnapshot?: Uint8Array,
  ): ClientPersistenceProvider {
    return this.persistenceFactory({
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId,
      docName,
      doc,
      serverSnapshot,
      accountId: this.accountId,
      storageScope: storage.scope,
    });
  }

  private validateStoredStateThenAttach(
    entry: ActivePoolEntry,
    serverInstanceId: string,
  ): Promise<void> {
    const storage = this.storage;
    if (storage === undefined || this.isAwaitingOrMovedPage(entry.docName))
      return Promise.resolve();
    entry.persistenceAttachTask ??= this.runStoredStateValidation(entry, serverInstanceId, storage);
    return entry.persistenceAttachTask;
  }

  private async runStoredStateValidation(
    entry: ActivePoolEntry,
    serverInstanceId: string,
    storage: PoolStorage,
  ): Promise<void> {
    const docName = entry.docName;
    const entryIsCurrent = (): boolean =>
      this._entries.get(docName) === entry &&
      entry.kind === 'active' &&
      entry.persistence === null &&
      !this.pendingClears.has(docName);
    if (!entryIsCurrent()) return;
    let storedEpoch: string | null;
    try {
      storedEpoch = await new Promise<string | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new StoredEpochPeekTimeoutError(docName, this.clearDataTimeoutMs));
        }, this.clearDataTimeoutMs);
        this.peekStoredEpoch({
          branch: UNKNOWN_BRANCH_SENTINEL,
          serverInstanceId,
          docName,
          accountId: this.accountId,
          storageScope: storage.scope,
        }).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err: unknown) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(docName),
        phase: 'peek',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!entryIsCurrent()) return;
    if (storedEpoch === null) {
      this.attachValidatedPersistence(entry, serverInstanceId, storage);
      return;
    }
    if (!entry.hasSynced) {
      await this.awaitFirstSyncOrDestroy(entry);
      if (!entryIsCurrent() || !entry.hasSynced) return;
    }
    const liveEpochRaw = entry.provider.document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
    const liveEpoch =
      typeof liveEpochRaw === 'string' && liveEpochRaw.length > 0 ? liveEpochRaw : null;
    if (liveEpoch === storedEpoch) {
      this.attachValidatedPersistence(entry, serverInstanceId, storage);
      return;
    }
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-doc-lineage-mismatch',
      ...this.recoveryTelemetryBase(docName),
      via: 'stored-state-validation',
      staleEpoch: storedEpoch,
      liveEpoch: liveEpoch ?? '<absent>',
    });
    const wasActive = this.activeDocName === docName;
    await this.clearAndReopen(docName, wasActive, entry.backgroundOnly);
  }

  private attachValidatedPersistence(
    entry: ActivePoolEntry,
    serverInstanceId: string,
    storage: PoolStorage,
  ): void {
    const docName = entry.docName;
    try {
      const persistence = this.buildPersistence(
        storage,
        serverInstanceId,
        docName,
        entry.provider.document,
        entry.serverSnapshot,
      );
      delete entry.serverSnapshot;
      entry.persistence = persistence;
      entry.persistenceBranch = UNKNOWN_BRANCH_SENTINEL;
      this.notify();
      this.lifecycle.retry();
      this.scheduleCacheBackfill(entry, persistence);
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(docName),
        phase: 'attach',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleCacheBackfill(
    entry: ActivePoolEntry,
    persistence: ClientPersistenceProvider,
  ): void {
    void this.backfillCacheAfterFirstSync(entry, persistence).catch((err: unknown) => {
      if (
        err instanceof ClientPersistenceLineageMismatchError &&
        this._entries.get(entry.docName) === entry &&
        entry.kind === 'active' &&
        entry.persistence === persistence
      ) {
        this.reportCopyOfOtherLineage(entry.docName, 'backfill', err);
        void this.clearAndReopen(
          entry.docName,
          this.activeDocName === entry.docName,
          entry.backgroundOnly,
        );
        return;
      }
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(entry.docName),
        phase: 'backfill',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async backfillCacheAfterFirstSync(
    entry: ActivePoolEntry,
    persistence: ClientPersistenceProvider,
  ): Promise<void> {
    if ((await persistence.whenSynced) !== 'loaded') return;
    if (!entry.hasSynced) {
      await this.awaitFirstSyncOrDestroy(entry);
    }
    if (
      this._entries.get(entry.docName) !== entry ||
      entry.kind !== 'active' ||
      entry.persistence !== persistence ||
      !entry.hasSynced
    ) {
      return;
    }
    await persistence.flushFullState();
    if (entry.persistence === persistence) entry.serverCopyStored = true;
  }

  private async awaitFirstSyncOrDestroy(entry: ActivePoolEntry): Promise<void> {
    if (entry.hasSynced) return;
    await new Promise<void>((resolve) => {
      const settle = (): void => {
        entry.provider.off('synced', settle);
        entry.provider.off('destroy', settle);
        resolve();
      };
      entry.provider.on('synced', settle);
      entry.provider.on('destroy', settle);
    });
  }

  private attachDeferredPersistence(serverInstanceId: string): void {
    for (const entry of Array.from(this._entries.values())) {
      if (entry.kind !== 'active') continue;
      if (entry.persistence !== null) continue;
      if (this._entries.get(entry.docName) !== entry) continue;
      if (entry.hasSynced && entry.lineageEpochRecordAtOpen !== null) {
        const liveEpoch = entry.provider.document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
        if (
          typeof liveEpoch === 'string' &&
          liveEpoch.length > 0 &&
          liveEpoch !== entry.lineageEpochRecordAtOpen
        ) {
          const docName = entry.docName;
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-doc-lineage-mismatch',
            ...this.recoveryTelemetryBase(docName),
            via: 'deferred-attach',
            staleEpoch: entry.lineageEpochRecordAtOpen,
            liveEpoch,
          });
          const wasActive = this.activeDocName === docName;
          void this.clearAndReopen(docName, wasActive, entry.backgroundOnly);
          continue;
        }
      }
      void this.validateStoredStateThenAttach(entry, serverInstanceId);
    }
  }

  getServerRestartRecoveryState(): ServerRestartRecoveryState {
    return this.serverRestartRecoveryState;
  }

  onServerRestartRecoveryStart(listener: (docNames: readonly string[]) => void): () => void {
    this.restartRecoveryStartListeners.add(listener);
    return () => {
      this.restartRecoveryStartListeners.delete(listener);
    };
  }

  observeDiskAck(docName: string, sv: Uint8Array): void {
    const entry = this.entries.get(docName);
    if (entry?.kind !== 'active') return;
    entry.lastDiskAckedSV = mergeStateVectors(entry.lastDiskAckedSV, sv);
  }

  observeDiskAckBatch(svsByDocName: Record<string, Uint8Array>): void {
    for (const [docName, sv] of Object.entries(svsByDocName)) {
      this.observeDiskAck(docName, sv);
    }
  }

  private readonly docLineages = new Map<string, LineageRecord>();

  private readStoredLineages(): Map<string, LineageRecord> {
    const lineages = new Map<string, LineageRecord>();
    const instanceId = this.persistenceInstanceId();
    if (instanceId === null) return lineages;
    try {
      const raw = this.storage?.docLineageEpochs.read() ?? null;
      if (raw === null) return lineages;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return lineages;
      const envelope = parsed as {
        branch?: unknown;
        serverInstanceId?: unknown;
        epochs?: unknown;
        documentIds?: unknown;
      };
      if (envelope.branch !== UNKNOWN_BRANCH_SENTINEL) return lineages;
      if (this.accountId === undefined && envelope.serverInstanceId !== instanceId) return lineages;
      if (typeof envelope.epochs !== 'object' || envelope.epochs === null) return lineages;
      const documentIds = new Map(
        typeof envelope.documentIds === 'object' && envelope.documentIds !== null
          ? Object.entries(envelope.documentIds as Record<string, unknown>)
          : [],
      );
      for (const [docName, epoch] of Object.entries(envelope.epochs as Record<string, unknown>)) {
        if (typeof epoch !== 'string' || epoch.length === 0) continue;
        const documentId = documentIds.get(docName);
        lineages.set(docName, {
          epoch,
          documentId: typeof documentId === 'string' && documentId.length > 0 ? documentId : null,
        });
      }
    } catch (err: unknown) {
      console.warn(
        JSON.stringify({
          event: 'ok-lineage-epoch-envelope-read-error',
          errorName: err instanceof Error ? err.name : typeof err,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return lineages;
  }

  private getRecordedLineage(
    docName: string,
    stored?: Map<string, LineageRecord>,
  ): LineageRecord | null {
    return (
      this.docLineages.get(docName) ?? (stored ?? this.readStoredLineages()).get(docName) ?? null
    );
  }

  private persistLineageChange(docName: string, lineage: LineageRecord | null): void {
    const instanceId = this.persistenceInstanceId();
    if (instanceId === null) return;
    const lineages = this.readStoredLineages();
    if (lineage === null) {
      if (!lineages.delete(docName)) return;
    } else {
      lineages.set(docName, lineage);
    }
    const recorded = [...lineages];
    this.storage?.docLineageEpochs.write(
      JSON.stringify({
        branch: UNKNOWN_BRANCH_SENTINEL,
        serverInstanceId: instanceId,
        epochs: Object.fromEntries(recorded.map(([name, { epoch }]) => [name, epoch])),
        documentIds: Object.fromEntries(
          recorded.flatMap(([name, { documentId }]) =>
            documentId === null ? [] : [[name, documentId]],
          ),
        ),
      }),
    );
  }

  private recordLineage(docName: string, lineage: LineageRecord): void {
    const known = this.docLineages.get(docName);
    if (known?.epoch === lineage.epoch && known.documentId === lineage.documentId) return;
    this.docLineages.set(docName, lineage);
    this.persistLineageChange(docName, lineage);
  }

  private deleteLineageRecord(docName: string): void {
    this.docLineages.delete(docName);
    this.persistLineageChange(docName, null);
  }

  private withClearDataTimeout(docName: string, promise: Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new ClientPersistenceClearTimeoutError(docName, this.clearDataTimeoutMs));
      }, this.clearDataTimeoutMs);
      promise.then(
        () => {
          clearTimeout(timeout);
          resolve();
        },
        (err: unknown) => {
          clearTimeout(timeout);
          reject(err);
        },
      );
    });
  }

  private recoveryTelemetryBase(
    docName: string,
    staleClaimOverride?: string | undefined,
  ): { docName: string; branch: string; serverInstanceId?: string; project?: string } {
    const branch = UNKNOWN_BRANCH_SENTINEL;
    const base: { docName: string; branch: string; serverInstanceId?: string; project?: string } = {
      docName,
      branch,
    };
    const stale =
      staleClaimOverride !== undefined ? staleClaimOverride : this.recoveryMismatchStaleClaim;
    if (stale !== undefined && stale.length > 0) {
      base.serverInstanceId = stale;
    }
    if (this.storageNamespace !== null) {
      base.project = fnv1aDigest(cloudBrainStorageKey(this.storageNamespace));
    }
    return base;
  }

  private emitStructuredClientRecoveryEvent(parts: Record<string, string | number>): void {
    console.warn(JSON.stringify(parts));
  }

  private async returnClaimedReplay(
    key: ReplayOutboxKey,
    claimed: ReplayOutboxEntry,
  ): Promise<'outbox' | 'nothing'> {
    try {
      return (await returnReplayOutboxEntry(key, claimed)) ? 'outbox' : 'nothing';
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-outbox-return-failed',
        ...this.recoveryTelemetryBase(key.docName),
        ...this.outboxFailureFields(err),
      });
      return 'nothing';
    }
  }

  private outboxFailureFields(err: unknown): {
    failureKind: 'timeout' | 'rejected';
    errorName: string;
    errorMessage: string;
  } {
    return {
      failureKind: err instanceof ReplayOutboxTimeoutError ? 'timeout' : 'rejected',
      errorName: err instanceof Error ? err.name : 'non-error-throw',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  private emitStructuredClientBreadcrumb(parts: Record<string, string | number | boolean>): void {
    console.info(JSON.stringify(parts));
  }

  private clearRecoveryMismatchStaleClaimIfTerminal(): void {
    const kind = this.serverRestartRecoveryState.kind;
    if (kind === 'idle' || kind === 'failed') {
      this.recoveryMismatchStaleClaim = undefined;
    }
  }

  private beginServerRestartRecovery(docNames: readonly string[], startedAt: number): void {
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-begin',
      phase: 'clearing-local-cache',
      docCount: docNames.length,
    });
    this.serverRestartRecoveryState = {
      kind: 'recovering',
      phase: 'clearing-local-cache',
      docNames,
      failedDocNames: [],
      startedAt,
    };
    for (const listener of this.restartRecoveryStartListeners) listener(docNames);
    for (const docName of docNames) {
      invalidateSyncPromise(docName);
    }
    this.notify();
  }

  private enterServerRestartReconnect(
    docNames: readonly string[],
    failedDocNames: readonly string[],
    startedAt: number,
    failureReason: 'clear-data-failed' | 'clear-data-timeout',
  ): void {
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-reconnecting',
      docCount: docNames.length,
      failedCount: failedDocNames.length,
    });
    if (docNames.length === 0) {
      this.serverRestartRecoveryState =
        failedDocNames.length === 0
          ? IDLE_SERVER_RESTART_RECOVERY
          : {
              kind: 'failed',
              reason: failureReason,
              docNames: failedDocNames,
              failedDocNames,
              startedAt,
            };
      this.clearRecoveryMismatchStaleClaimIfTerminal();
      this.notify();
      return;
    }

    this.serverRestartRecoveryState = {
      kind: 'recovering',
      phase: 'reconnecting',
      docNames,
      failedDocNames,
      startedAt,
      ...(failedDocNames.length > 0 ? { clearFailureReason: failureReason } : {}),
    };
    this.notify();
  }

  private markServerRestartRecoverySynced(docName: string): void {
    const state = this.serverRestartRecoveryState;
    if (state.kind !== 'recovering' || state.phase !== 'reconnecting') return;
    if (!state.docNames.includes(docName)) return;

    const remaining = state.docNames.filter((candidate) => candidate !== docName);
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-synced',
      docName,
      remaining: remaining.length,
    });
    if (remaining.length > 0) {
      this.serverRestartRecoveryState = { ...state, docNames: remaining };
      return;
    }

    if (state.failedDocNames.length > 0) {
      this.serverRestartRecoveryState = {
        kind: 'failed',
        reason: state.clearFailureReason ?? 'clear-data-failed',
        docNames: state.failedDocNames,
        failedDocNames: state.failedDocNames,
        startedAt: state.startedAt,
      };
      this.clearRecoveryMismatchStaleClaimIfTerminal();
      return;
    }

    this.serverRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
    this.clearRecoveryMismatchStaleClaimIfTerminal();
  }

  setRecoveryDocumentCreation(policy: RecoveryDocumentCreation | undefined): void {
    setRecoveryDocumentCreation(this.recoveryScope(), policy);
  }

  private mismatchInFlight: Promise<void> | null = null;
  private onRenameRedirect: RenameRedirectHandler | null = null;
  private onDocDeleted: ((args: { docName: string; hadOpenProvider: boolean }) => void) | null =
    null;
  canFollowListedChange(docName: string): boolean {
    return this.entries.get(docName)?.kind === 'active' && !this.pendingClears.has(docName);
  }

  waitForRedirect(docName: string, onUnavailable: () => void): boolean {
    const entry = this.entries.get(docName);
    if (entry?.kind !== 'active' || entry.syncState === 'suspended') return false;
    entry.onRedirectUnavailable = onUnavailable;
    return true;
  }

  setOnRenameRedirect(cb: RenameRedirectHandler | null): void {
    this.onRenameRedirect = cb;
  }
  setOnDocDeleted(
    cb: ((args: { docName: string; hadOpenProvider: boolean }) => void) | null,
  ): void {
    this.onDocDeleted = cb;
  }

  setOnChange(cb: PoolChangeCallback | null): void {
    this.onChange = cb;
  }

  private notify(): void {
    this.onChange?.();
  }

  private evictListeners = new Set<(docName: string, cause: EditorTeardownCause) => void>();

  onEvict(cb: (docName: string, cause: EditorTeardownCause) => void): () => void {
    this.evictListeners.add(cb);
    return () => {
      this.evictListeners.delete(cb);
    };
  }

  private fireEvict(docName: string): void {
    const cause: EditorTeardownCause = this.closingForRename.has(docName) ? 'renamed' : 'closed';
    for (const listener of this.evictListeners) {
      try {
        listener(docName, cause);
      } catch (err) {
        console.warn(`[ProviderPool] evict listener threw for ${docName}:`, err);
      }
    }
  }

  private touch(docName: string): void {
    const idx = this.lruOrder.indexOf(docName);
    if (idx !== -1) this.lruOrder.splice(idx, 1);
    this.lruOrder.push(docName);
  }

  setVisibleDocNames(names: ReadonlySet<string>): void {
    const next = new Set<string>();
    for (const docName of names) {
      if (!isSystemDoc(docName)) next.add(docName);
    }

    if (
      next.size === this.visibleDocNames.size &&
      [...next].every((docName) => this.visibleDocNames.has(docName))
    ) {
      return;
    }

    this.visibleDocNames = next;
    this.closeMovedPagesNoLongerShown();
    this.trimToCapacity();
    this.reconcileSubscriptions();
    mark('ok/pool/visible-set', {
      visibleCount: this.visibleDocNames.size,
      poolSize: this.entries.size,
    });
  }

  setActivityDocNames(names: ReadonlySet<string>): boolean {
    this.activityDocNames = names;
    this.closeMovedPagesNoLongerShown();
    const managed = this.reconcileSubscriptions();
    this.pendingDocumentSync?.wake();
    return managed;
  }

  private canResumeDocument(docName: string): boolean {
    if (this.isAwaitingOrMovedPage(docName)) return false;
    return (
      this.pendingDocumentSync === null ||
      this.isShownInEditor(docName) ||
      this.offlineCacheDocName === docName ||
      this.pendingDocumentSync.isDraining(docName)
    );
  }

  private reconcileSubscriptions(): boolean {
    if (this.pendingDocumentSync === null) return false;
    for (const [docName, entry] of this._entries) {
      if (entry.kind !== 'active') continue;
      const managed = this.managedProviders.get(entry.provider);
      if (
        this.canResumeDocument(docName) &&
        (!this.lifecycle.isSuspended || this.pendingDocumentSync.isDraining(docName))
      )
        managed?.resume();
      else managed?.suspend();
    }
    return true;
  }

  protected isTakingOverInBackground(docName: string): boolean {
    return this.pendingDocumentSync?.isDraining(docName) ?? false;
  }

  private isShownInEditor(docName: string): boolean {
    return this.isProtected(docName) || this.activityDocNames?.has(docName) === true;
  }

  private isProtected(docName: string): boolean {
    return docName === this.activeDocName || this.visibleDocNames.has(docName);
  }

  private effectiveCapacity(): number {
    const protectedCount =
      this.visibleDocNames.size +
      (this.activeDocName !== null && !this.visibleDocNames.has(this.activeDocName) ? 1 : 0);
    return Math.max(this.maxSize, protectedCount);
  }

  private trimToCapacity(): void {
    while (this.entries.size > this.effectiveCapacity() && this.evictLru()) {}
  }

  private openReadOnly(source: ReadOnlyDocument): PoolEntry {
    const existing = this.entries.get(source.docName);
    if (existing) return existing;
    const provider = this.session.createProvider({
      name: source.docName,
      token: buildAuthToken('page', null, null),
    });
    markReadOnlyDocumentProvider(provider);
    provider.awareness?.setLocalState(null);
    const entry: ActivePoolEntry = {
      kind: 'active',
      backgroundOnly: false,
      provider,
      docName: source.docName,
      poolEventId: randomUUID(),
      lastAccessedAt: Date.now(),
      syncState: 'connecting',
      hasSynced: false,
      bridgeSetupFailed: false,
      lastServerSyncedSV: null,
      lastDiskAckedSV: null,
      lineageEpochRecordAtOpen: null,
      pendingBrainCopy: false,
      persistenceBranch: '',
      persistence: null,
      observerCleanup: null,
      observerFireCounterCleanup: null,
      pendingRecycleTimer: null,
      serverDrivenCloseReauthInFlight: false,
      serverDrivenCloseReauthAttempts: 0,
    };
    provider.on('synced', ({ state }: { state: boolean }) => {
      if (!state) return;
      entry.syncState = 'synced';
      entry.hasSynced = true;
      this.notify();
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      if (reason === COLLABORATION_REJECTION.permissionDenied) {
        console.warn(
          JSON.stringify({ event: 'ok-file-auth-recheck', docName: source.docName, reason }),
        );
        this.session.detach(provider);
        source.onRejected(COLLABORATION_REJECTION.permissionDenied);
        return;
      }
      if (
        reason === COLLABORATION_REJECTION.residentLimit ||
        reason === COLLABORATION_REJECTION.documentOpenTooLarge
      ) {
        console.warn(
          JSON.stringify({ event: 'ok-file-auth-unavailable', docName: source.docName, reason }),
        );
        this.session.detach(provider);
        source.onRejected(reason);
        return;
      }
      const rejection = parseDocumentAuthRejection(reason);
      if (rejection === null) {
        console.warn(JSON.stringify({ event: 'ok-auth-failed-unknown-reason', reason }));
        this.session.detach(provider);
        source.onRejected('unknown-rejection');
        return;
      }
      const kind = rejection.kind;
      switch (kind) {
        case COLLABORATION_REJECTION.temporarilyUnavailable:
          return;
        case 'rename-redirect':
          if (rejection.payload === undefined) {
            console.warn(
              JSON.stringify({
                event: 'rename-redirect-missing-payload',
                fromDocName: source.docName,
              }),
            );
            return;
          }
          this.session.detach(provider);
          source.onRenameRedirect(rejection.payload);
          return;
        case 'brain-mismatch':
        case 'server-instance-mismatch':
        case 'doc-lineage-mismatch':
        case 'client-outdated':
        case COLLABORATION_REJECTION.projectOpenFailed:
        case CLOUD_AUTH_ERROR.principalMismatch:
        case 'doc-deleted':
        case COLLABORATION_REJECTION.documentNotText:
        case COLLABORATION_REJECTION.editAccessRequired:
          this.session.detach(provider);
          source.onRejected(kind);
          return;
        default: {
          const exhaustive: never = kind;
          return exhaustive;
        }
      }
    });
    provider.on('disconnect', () => {
      entry.syncState = 'disconnected';
      this.notify();
    });
    this._entries.set(source.docName, entry);
    this.touch(source.docName);
    this.notify();
    return entry;
  }

  open(docName: string, backgroundOnly = false): PoolEntry | null {
    if (this.readOnlyDocument !== undefined)
      return docName === this.readOnlyDocument.docName && !backgroundOnly
        ? this.openReadOnly(this.readOnlyDocument)
        : null;
    if (isSystemDoc(docName)) return null;

    const pooled = this.entries.get(docName);
    if (this.pendingRenames.has(docName)) return pooled?.kind === 'active' ? pooled : null;
    if (
      pooled !== undefined &&
      pooled.kind === 'active' &&
      pooled.hasSynced &&
      pooled.syncState === 'disconnected' &&
      pooled.provider.unsyncedChanges === 0 &&
      !hasMaterializedLocalContent(pooled.provider.document)
    ) {
      mark('ok/pool/recycle-disconnected-on-open', { docName });
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-recycle-disconnected-on-open',
        docName,
      });
      this.recycleDisconnectedEntry(docName);
      const reopened = this.entries.get(docName);
      if (reopened !== undefined) return reopened;
    }

    const existing = this.entries.get(docName);
    if (existing) {
      if (!backgroundOnly) existing.backgroundOnly = false;
      const held = this.pagesAwaitingCreate.get(docName);
      if (held !== undefined && !backgroundOnly) held.tabClosed = false;
      const previousAccessedAt = existing.lastAccessedAt;
      existing.lastAccessedAt = Date.now();
      this.touch(docName);
      this.notify();
      mark('ok/pool/open', {
        docName,
        hit: true,
        lastAccessedAt: previousAccessedAt,
        poolEventId: existing.poolEventId,
      });
      mark.count('ok/pool/open', { hit: true });
      return existing;
    }

    const openStartMs = Date.now();

    if (this.entries.size >= this.effectiveCapacity()) {
      this.evictLru();
    }

    const expectedServerInstanceId = this.cachedServerInstanceId;
    const openedAwaitingCreate = this.pagesAwaitingCreate.has(docName);
    const lineageRecordAtOpen = this.getRecordedLineage(docName);
    const lineageEpochRecordAtOpen = lineageRecordAtOpen?.epoch ?? null;
    const tabIdentityAtOpen = this.tabIdentity;
    const claimsRecordedLineage = this.persistenceInstanceId() !== null;
    let claimedLineageEpoch = claimsRecordedLineage ? lineageEpochRecordAtOpen : null;
    const recordedDocumentId = claimsRecordedLineage
      ? (lineageRecordAtOpen?.documentId ?? null)
      : null;
    const document = new Y.Doc();
    const provider = createCollaborationProvider(
      {
        name: docName,
        document,
        token: () =>
          buildAuthToken(
            'page',
            tabIdentityAtOpen,
            this.accountId !== undefined
              ? null
              : openedAwaitingCreate
                ? this.cachedServerInstanceId
                : expectedServerInstanceId,
            {
              expectedDocLineageEpoch: claimedLineageEpoch,
              expectedDocumentId:
                this.createdDocumentIds.get(document) ??
                documentLineageId(document) ??
                recordedDocumentId,
            },
          ),
      },
      this.session,
    );
    trackSyncFailure(docName, provider);
    if (openedAwaitingCreate) {
      markAwaitingCreate(provider);
      const keepHeldText = () => {
        const copies = this.heldPageCopiesShownAs(docName, provider);
        if (copies !== null) this.scheduleHeldPageCopy(copies);
      };
      provider.document.on('update', keepHeldText);
      provider.on('destroy', () => provider.document.off('update', keepHeldText));
    }

    const persistenceServerInstanceId = this.persistenceInstanceId();
    reconcileCacheLoadsThroughSync(provider);
    if (this.clearFailures.has(docName)) {
      void this.runCloseAndClearPersistence(docName);
    }
    const pendingClearForDocName = this.pendingClears.get(docName);
    const pendingBrainCopy =
      lineageEpochRecordAtOpen === null &&
      this.storageNamespace !== null &&
      this.isPendingBrain(this.storageNamespace);
    const idbAttachStart = import.meta.env.PROD === true ? 0 : performance.now();
    const persistence: ClientPersistenceProvider | null =
      this.storage !== undefined &&
      persistenceServerInstanceId !== null &&
      pendingClearForDocName === undefined &&
      !openedAwaitingCreate &&
      (lineageEpochRecordAtOpen !== null || pendingBrainCopy)
        ? this.buildPersistence(
            this.storage,
            persistenceServerInstanceId,
            docName,
            provider.document,
          )
        : null;
    if (import.meta.env.PROD !== true) {
      if (persistence !== null) {
        mark(
          'ok/pool/idb-attach',
          { docName, serverInstanceId: persistenceServerInstanceId ?? '' },
          { startTime: idbAttachStart, duration: 0 },
        );
        persistence.whenSynced.then(
          (load) => {
            if (load !== 'loaded') return;
            const now = performance.now();
            mark(
              'ok/pool/synced-after-idb',
              { docName, durationMs: Math.round((now - idbAttachStart) * 1000) / 1000 },
              { startTime: idbAttachStart, duration: now - idbAttachStart },
            );
          },
          () => undefined,
        );
      } else {
        mark(
          'ok/pool/idb-bypass-no-epoch',
          {
            docName,
            reason:
              this.storage === undefined
                ? 'no-storage-scope'
                : persistenceServerInstanceId === null
                  ? 'no-epoch'
                  : pendingClearForDocName !== undefined
                    ? 'pending-clear'
                    : 'stored-state-validation',
          },
          { startTime: idbAttachStart, duration: 0 },
        );
      }
    }

    let incomingServerDoc = persistence === null ? new Y.Doc() : null;
    const poolEventId = randomUUID();
    const listing = getPageListCache();
    const listingSuppressed =
      this.lineageChangeGenerations.get(docName) === pageListRefreshGeneration();
    const entry: ActivePoolEntry = {
      backgroundOnly,
      kind: 'active',
      provider,
      persistence,
      lastServerSyncedSV: null,
      lastDiskAckedSV: null,
      observerCleanup: null,
      observerFireCounterCleanup: installProviderObserverCounter(provider.document, docName),
      syncState: 'connecting',
      docName,
      lastAccessedAt: Date.now(),
      poolEventId,
      hasSynced: false,
      pendingRecycleTimer: null,
      bridgeSetupFailed: false,
      serverDrivenCloseReauthInFlight: false,
      serverDrivenCloseReauthAttempts: 0,
      lineageEpochRecordAtOpen,
      pendingBrainCopy,
      persistenceBranch: UNKNOWN_BRANCH_SENTINEL,
      editorKind: listingSuppressed ? undefined : snapshotDocumentEditorKind(listing, docName),
      ...(!listingSuppressed && listing !== null
        ? { editorKindScope: listing.scope ?? brainDirectoryScope() }
        : {}),
    };
    mark('ok/pool/open', { docName, hit: false, poolEventId });
    mark.count('ok/pool/open', { hit: false });

    const onServerMessage = ({ message }: onMessageParameters) => {
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      const sync = readServerSyncUpdate(message.decoder.arr);
      if (sync === null) return;
      entry.serverHeldClocks ??= new Map();
      advanceHeldClocks(entry.serverHeldClocks, updateRanges(sync.decoded.structs));
      entry.deletionReceipts ??= new DocumentDeletionReceipts();
      entry.deletionReceipts.confirm(sync.decoded.ds);
      if (incomingServerDoc === null) return;
      Y.applyUpdate(incomingServerDoc, sync.update);
      if (sync.kind !== 'snapshot') return;
      queueMicrotask(() => {
        if (
          incomingServerDoc === null ||
          entry.kind !== 'active' ||
          this.entries.get(docName) !== entry
        )
          return;
        const epoch = incomingServerDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
        if (typeof epoch === 'string' && epoch.length > 0 && globalThis.crypto?.subtle) {
          entry.serverContentHash = documentContentHash(incomingServerDoc);
          const snapshot = Y.encodeStateAsUpdate(incomingServerDoc);
          if (entry.persistence === null) entry.serverSnapshot = snapshot;
          else
            entry.serverSnapshotWrite = entry.persistence
              .recordServerSnapshot?.(snapshot)
              .catch((error: unknown) => {
                this.emitStructuredClientRecoveryEvent({
                  event: 'ok-client-server-snapshot-save-failed',
                  ...this.recoveryTelemetryBase(docName),
                  errorName: error instanceof Error ? error.name : 'non-error-throw',
                });
              });
        }
        incomingServerDoc.destroy();
        incomingServerDoc = null;
      });
    };
    provider.on('message', onServerMessage);
    const onServerSnapshot = ({ message }: onMessageParameters) => {
      if (
        entry.kind !== 'active' ||
        this.entries.get(docName) !== entry ||
        entry.replacedLineage !== undefined
      )
        return;
      const snapshot = readServerSnapshot(message.decoder.arr);
      if (snapshot === null) return;
      const replaced = captureReplacedLineage(
        provider.document,
        snapshot,
        entry.lastDiskAckedSV ?? entry.lastServerSyncedSV,
        recoveryCopySelection(entry),
      );
      if (replaced !== null) entry.replacedLineage = replaced;
    };
    provider.on('message', onServerSnapshot);
    const onServerStateVector = ({ message }: onMessageParameters) => {
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      const serverClocks = readServerStateVector(message.decoder.arr);
      if (serverClocks === null) return;
      entry.serverHeldClocks ??= new Map();
      advanceHeldClocks(entry.serverHeldClocks, stateVectorRanges(serverClocks));
    };
    provider.on('message', onServerStateVector);
    const onDocumentSaveNotice = ({ payload }: onStatelessParameters) =>
      showDocumentSaveNotice(docName, payload);
    provider.on('stateless', onDocumentSaveNotice);
    let connectionSynced = false;
    let localRevision = 0;
    let localRevisionAtServerSync = 0;
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'connecting' || status === 'disconnected') connectionSynced = false;
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      if (status === 'connected') notifyConnectionRecovered();
      if (entry.syncState === 'suspended') {
        if (!this.pendingDocumentSync || status !== 'connecting' || this.lifecycle.isSuspended)
          return;
        entry.syncState = 'connecting';
      }
      if (status === 'disconnected') {
        entry.syncState = 'disconnected';
        this.notify();
      }
    };
    const clearOpenRefusalError = () => {
      if (
        entry.kind !== 'active' ||
        this.entries.get(docName) !== entry ||
        !entry.collaborationError
      )
        return;
      delete entry.collaborationError;
      this.notify();
    };
    const onSynced = ({ state }: { state: boolean }) => {
      if (
        !state ||
        this.session.isDocumentFragmentSyncDeferred(provider) ||
        entry.kind !== 'active' ||
        this.entries.get(docName) !== entry
      )
        return;
      connectionSynced = true;
      clearOpenRefusalError();
      if (entry.syncState === 'suspended') return;
      entry.syncState = 'synced';
      entry.hasSynced = true;
      localRevisionAtServerSync = localRevision;
      entry.localLoadedSnapshot = null;
      entry.lastServerSyncedSV = captureStateVector(provider.document);
      const syncedLineageEpoch = provider.document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      if (typeof syncedLineageEpoch === 'string' && syncedLineageEpoch.length > 0) {
        this.recordLineage(docName, {
          epoch: syncedLineageEpoch,
          documentId: documentLineageId(provider.document),
        });
        if (this.accountId !== undefined) claimedLineageEpoch = syncedLineageEpoch;
      }
      if (entry.pendingRecycleTimer) {
        clearTimeout(entry.pendingRecycleTimer);
        entry.pendingRecycleTimer = null;
      }
      this.markServerRestartRecoverySynced(docName);
      this.notify();

      if (
        !entry.observerCleanup &&
        !entry.backgroundOnly &&
        (!this.pendingDocumentSync?.isDraining(docName) ||
          (!this.lifecycle.isSuspended && this.isShownInEditor(docName)))
      ) {
        try {
          const doc = provider.document;
          const mdMgr = new MarkdownManager({ extensions: sharedExtensions });
          entry.observerCleanup = setupObservers({
            doc,
            xmlFragment: doc.getXmlFragment('default'),
            ytext: doc.getText('source'),
            mdManager: mdMgr,
            schema: getEditorSchema(),
            onSyncError: (direction, error) => {
              console.warn(`[Sync] ${direction} failed for ${docName}:`, error.message);
            },
          });
        } catch (err) {
          console.error(`[ProviderPool] setupObservers init failed for ${docName}:`, err);
          entry.bridgeSetupFailed = true;
          rejectSyncPromise(docName, new BridgeSetupError(docName, err));
        }
      }
    };
    const onDisconnect = () => {
      connectionSynced = false;
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      if (entry.syncState === 'suspended') return;
      entry.syncState = 'disconnected';
      this.notify();

      if (
        entry.hasSynced &&
        provider.unsyncedChanges === 0 &&
        !hasMaterializedLocalContent(provider.document) &&
        !entry.pendingRecycleTimer
      ) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-recycle-timer-armed',
          docName,
          debounceMs: this.recycleDebounceMs,
        });
        entry.pendingRecycleTimer = setTimeout(() => {
          if (entry.kind !== 'active') return;
          entry.pendingRecycleTimer = null;
          if (this.entries.get(docName) !== entry) return;
          if (provider.unsyncedChanges > 0) {
            mark('ok/pool/recycle-skipped-unsynced', { docName });
            this.emitStructuredClientBreadcrumb({
              event: 'ok-pool-recycle-skipped-unsynced',
              docName,
            });
            return;
          }
          this.recycleDisconnectedEntry(docName);
        }, this.recycleDebounceMs);
      }
    };

    const hasEditsSinceServerSync = (): boolean =>
      entry.hasSynced
        ? localRevision !== localRevisionAtServerSync
        : this.hasLocalEditsBeforeFirstSync(entry);

    const editableAtOpen = hasDocumentEditAccess(provider);
    const reopenAfterAccessCheck = (afterCheck: (access: BrainAccess) => void): void => {
      void this.refreshEditAccess().then(afterCheck);
    };
    const reopenWhenAccessChanged = (): void => {
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      reopenAfterAccessCheck((access) => {
        if (access.canEdit === editableAtOpen || this.entries.get(docName) !== entry) return;
        if (!provider.isAttached) return;
        this.session.detach(provider);
        void this.clearAndReopen(
          docName,
          this.activeDocName === docName,
          entry.backgroundOnly,
          'edit-refused',
        );
      });
    };
    const onAuthenticatedScope = ({ scope }: { scope: string }): void => {
      if ((scope === 'readonly') === editableAtOpen) reopenWhenAccessChanged();
    };
    const reopenKeepingRefusedEdits = (reason: string): Promise<void> =>
      this.clearAndReopen(
        docName,
        this.activeDocName === docName,
        entry.backgroundOnly,
        'edit-refused',
        (error) => {
          const saveFailed = error instanceof RecoveryPreservationError;
          const cause = saveFailed ? error.cause : error;
          console.warn(
            JSON.stringify({
              event: 'ok-live-edit-recovery-failed',
              docName,
              reason,
              step: saveFailed ? 'preserve' : 'clear',
              errorName:
                cause instanceof Error || cause instanceof DOMException ? cause.name : typeof cause,
            }),
          );
          if (this.entries.get(docName) !== entry) return;
          entry.syncState = 'disconnected';
          this.notify();
        },
      );
    const onAuthenticationFailed = ({ reason }: { reason: string }): void => {
      const kind = reason.split(':', 1)[0] ?? reason;
      const editRefusal = kind === COLLABORATION_REJECTION.editAccessRequired;
      if (
        PERMANENT_LIVE_EDIT_REFUSALS.has(kind) &&
        entry.kind === 'active' &&
        this.entries.get(docName) === entry &&
        (connectionSynced
          ? this.hasPendingEdits(entry)
          : kind === COLLABORATION_REJECTION.documentNotText && hasEditsSinceServerSync())
      ) {
        console.warn(JSON.stringify({ event: 'ok-live-edit-refused', docName, reason }));
        this.session.detach(provider);
        if (editRefusal)
          reopenAfterAccessCheck(() => {
            if (this.entries.get(docName) === entry) void reopenKeepingRefusedEdits(reason);
          });
        else void reopenKeepingRefusedEdits(reason);
        return;
      }
      if (reason === COLLABORATION_REJECTION.documentOpenTooLarge) {
        if (entry.kind === 'active' && this.entries.get(docName) === entry) {
          entry.collaborationError ??= new SyncPageSizeError(docName);
          this.notify();
        }
        return;
      }
      if (reason === COLLABORATION_REJECTION.documentOpenFailed) {
        if (entry.kind === 'active' && this.entries.get(docName) === entry) {
          entry.collaborationError ??= new SyncPageOpenError(docName);
          this.notify();
        }
        return;
      }
      if (reason === COLLABORATION_REJECTION.residentLimit) return;
      const rejection = parseDocumentAuthRejection(reason);
      if (rejection === null) {
        console.warn(
          JSON.stringify(
            reason === COLLABORATION_REJECTION.permissionDenied
              ? { event: 'ok-auth-permission-denied', docName, hasSynced: entry.hasSynced }
              : { event: 'ok-auth-failed-unknown-reason', reason },
          ),
        );
        if (entry.kind !== 'active' || this.entries.get(docName) !== entry || entry.hasSynced)
          return;
        entry.collaborationError ??= new SyncAccessError(docName);
        this.notify();
        if (!entry.localLoadedSnapshot || !this.hasLocalEditsBeforeFirstSync(entry)) return;
        reopenAfterAccessCheck((access) => {
          if (this.entries.get(docName) !== entry || entry.hasSynced) return;
          if (access.canEdit) {
            console.warn(JSON.stringify({ event: 'ok-refused-copy-kept', docName, reason }));
            return;
          }
          console.warn(JSON.stringify({ event: 'ok-live-edit-refused', docName, reason }));
          this.session.detach(provider);
          void reopenKeepingRefusedEdits(reason);
        });
        return;
      }
      const { kind: typed, payload } = rejection;
      if (typed === 'brain-mismatch') {
        if (this.session.hasLossListener) return;
        if (entry.kind === 'active' && this.entries.get(docName) === entry) {
          entry.collaborationError ??= new SyncAccessError(docName);
          this.notify();
        }
        this.session.detach(provider);
        return;
      }
      if (
        typed === COLLABORATION_REJECTION.temporarilyUnavailable ||
        typed === COLLABORATION_REJECTION.projectOpenFailed
      )
        return;
      if (typed === COLLABORATION_REJECTION.documentNotText) {
        if (entry.kind === 'active' && this.entries.get(docName) === entry) {
          entry.collaborationError ??= new SyncNotTextError(docName);
          this.notify();
        }
        return;
      }
      if (typed === COLLABORATION_REJECTION.editAccessRequired) {
        if (editableAtOpen) reopenWhenAccessChanged();
        return;
      }
      if (typed === 'client-outdated') {
        this.outdatedClientProviders.add(provider);
        this.session.detach(provider);
        this.onClientOutdated?.();
        return;
      }
      if (typed === CLOUD_AUTH_ERROR.principalMismatch) {
        this.accountMismatchProviders.add(provider);
        this.session.detach(provider);
        this.onPrincipalMismatch?.();
        return;
      }
      if (typed === 'server-instance-mismatch') {
        if (expectedServerInstanceId === null) {
          return;
        }
        this.handleServerInstanceMismatch(expectedServerInstanceId);
        return;
      }
      if (typed === 'rename-redirect') {
        if (
          entry.kind !== 'active' ||
          this.entries.get(docName) !== entry ||
          this.pendingRenames.has(docName)
        )
          return;
        if (payload === undefined || payload.length === 0) {
          console.warn(
            JSON.stringify({
              event: 'rename-redirect-missing-payload',
              fromDocName: docName,
            }),
          );
          return;
        }
        const fromDocName = docName;
        const toDocName = payload;
        delete entry.onRedirectUnavailable;
        this.deleteLineageRecord(fromDocName);
        const existing = this.entries.get(fromDocName);
        const hadOpenProvider = existing !== undefined && existing.kind === 'active';
        this.redirectCounts.set(entry, (this.redirectCounts.get(entry) ?? 0) + 1);
        this.onRenameRedirect?.({
          fromDocName,
          toDocName,
          hadOpenProvider,
          hadSynced: entry.hasSynced,
        });
        return;
      }
      if (typed === 'doc-deleted') {
        if (entry.kind === 'active') delete entry.onRedirectUnavailable;
        this.deleteLineageRecord(docName);
        const existing = this.entries.get(docName);
        const hadOpenProvider = existing !== undefined && existing.kind === 'active';
        this.onDocDeleted?.({ docName, hadOpenProvider });
        return;
      }
      if (typed === 'doc-lineage-mismatch') {
        if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
        entry.onRedirectUnavailable?.();
        delete entry.onRedirectUnavailable;
        if (this.entries.get(docName) !== entry || this.pendingRenames.has(docName)) return;
        this.deleteLineageRecord(docName);
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-doc-lineage-mismatch',
          ...this.recoveryTelemetryBase(docName),
          via: 'auth-rejection',
          staleEpoch: entry.lineageEpochRecordAtOpen ?? '',
        });
        if (!this.listingPostdatesLineage(entry))
          this.lineageChangeGenerations.set(docName, pageListRefreshGeneration());
        const wasActive = this.activeDocName === docName;
        void this.clearAndReopen(docName, wasActive, entry.backgroundOnly);
        return;
      }
      const _never: never = typed;
      void _never;
    };

    let storageFullRetry: ReturnType<typeof setTimeout> | null = null;
    let savesRefusedRetries = 0;
    const onMessageTooBig = ({ event }: { event?: { code?: number } }): void => {
      if (event?.code !== MESSAGE_TOO_BIG_CLOSE_CODE) return;
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      const limit = isCloudHost()
        ? CLOUD_REQUEST_MAX_BYTES
        : LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT;
      const unsentBytes = unsentUpdateFrameBytes(entry);
      if (unsentBytes <= limit) return;
      console.warn(
        JSON.stringify({
          event: 'ok-live-edit-refused',
          docName,
          reason: 'message-too-large',
          unsentBytes,
          limitBytes: limit,
        }),
      );
      this.session.detach(provider);
      void reopenKeepingRefusedEdits('message-too-large');
    };
    const onServerDrivenClose = ({ event }: { event?: { code?: number; reason?: string } }) => {
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      if (entry.syncState === 'suspended') return;
      if (!event?.reason) return;
      if (event.reason === BRAIN_STORAGE_FULL_REASON || event.reason === 'brain-storage-full') {
        markDocRefusedForStorage(docName);
        console.warn(
          JSON.stringify({ event: 'ok-provider-brain-storage-full', docName, code: event.code }),
        );
        if (storageFullRetry !== null) return;
        storageFullRetry = setTimeout(() => {
          storageFullRetry = null;
          if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
          if (!isDocRefusedForStorage(docName)) return;
          void this.session.reopenDocumentConnection(provider).catch(() => undefined);
        }, STORAGE_FULL_RETRY_MS);
        return;
      }
      if (event.reason === SAVES_REFUSED_STORAGE_FULL_REASON) {
        showDocumentSaveNotice(docName, documentSavesRefusedNotice('storage-full'));
        if (storageFullRetry !== null) return;
        const backoff = Math.min(
          SAVES_REFUSED_RETRY_CEILING_MS,
          SAVES_REFUSED_RETRY_MS * 2 ** savesRefusedRetries,
        );
        savesRefusedRetries += 1;
        storageFullRetry = setTimeout(
          () => {
            storageFullRetry = null;
            if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
            void this.session.reopenDocumentConnection(provider).catch(() => undefined);
          },
          backoff / 2 + Math.random() * (backoff / 2),
        );
        return;
      }
      if (event.reason === COLLABORATION_REJECTION.residentLimit) return;
      if (event.code === FORCED_CLOSE_CODE && event.reason === FORCED_CLOSE_REASON) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-provider-half-open-forced-close',
          docName,
          code: event.code,
          reason: event.reason,
        });
        return;
      }
      if (isPhysicalCollaborationClose(provider, event)) return;
      if (entry.serverDrivenCloseReauthInFlight) return;
      if (entry.serverDrivenCloseReauthAttempts >= SERVER_DRIVEN_CLOSE_REAUTH_CEILING) {
        if (!this.session.deferDocumentReopen(provider)) return;
        if (entry.serverDrivenCloseReauthAttempts === SERVER_DRIVEN_CLOSE_REAUTH_CEILING) {
          entry.serverDrivenCloseBackoffStartedAt = performance.now();
          console.warn(
            JSON.stringify({
              event: 'ok-provider-server-driven-close-reauth-ceiling',
              retryMode: 'backoff',
              docName,
              attempts: SERVER_DRIVEN_CLOSE_REAUTH_CEILING,
              reason: event?.reason ?? '<unknown>',
              code: event?.code ?? null,
            }),
          );
        }
        entry.serverDrivenCloseReauthAttempts += 1;
        return;
      }
      entry.serverDrivenCloseReauthAttempts += 1;
      entry.serverDrivenCloseReauthInFlight = true;
      this.session
        .reopenDocumentConnection(provider)
        .catch((err: unknown) => {
          console.warn(
            JSON.stringify({
              event: 'ok-provider-server-driven-close-reauth-failed',
              docName,
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          if (entry.kind === 'active' && this.entries.get(docName) === entry) {
            entry.serverDrivenCloseReauthInFlight = false;
          }
        });
      console.info(
        JSON.stringify({
          event: 'ok-provider-server-driven-close-reauth',
          docName,
          reason: event.reason,
          code: event?.code ?? null,
        }),
      );
    };

    provider.on('authenticated', clearOpenRefusalError);
    provider.on('authenticated', onAuthenticatedScope);
    provider.on('status', onStatus);
    provider.on('synced', onSynced);
    provider.on('close', () => {
      connectionSynced = false;
    });
    provider.on('disconnect', onDisconnect);
    provider.on('authenticationFailed', onAuthenticationFailed);
    provider.on('close', onMessageTooBig);
    provider.on('close', onServerDrivenClose);
    provider.on('unsyncedChanges', ({ number }: { number: number }) => {
      if (number === 0) {
        if (entry.serverDrivenCloseBackoffStartedAt !== undefined) {
          this.emitStructuredClientBreadcrumb({
            event: 'ok-provider-server-driven-close-recovered',
            docName,
            retrySchedules:
              entry.serverDrivenCloseReauthAttempts - SERVER_DRIVEN_CLOSE_REAUTH_CEILING,
            backoffMs: performance.now() - entry.serverDrivenCloseBackoffStartedAt,
          });
          delete entry.serverDrivenCloseBackoffStartedAt;
        }
        entry.serverDrivenCloseReauthAttempts = 0;
        clearDocRefusedForStorage(docName);
        if (savesRefusedRetries > 0) {
          savesRefusedRetries = 0;
          dismissDocumentSaveNotice(docName);
        }
      }
      this.emitUnsyncedWork();
    });
    this.emitUnsyncedWork();
    if (persistence !== null) this.trackLocalCopy(entry, persistence);

    const staleClaimAtReplayInstall = this.recoveryMismatchStaleClaim;
    const replayCannotChangeDocument = (): void => {
      if (!this.replaysThatCanChangeDocument.delete(provider)) return;
      if (entry.kind === 'active' && this.entries.get(docName) === entry)
        this.runHeldWritesIfLocalEditsReachedServer(entry);
    };
    const runReplay = async (): Promise<void> => {
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      const branch = UNKNOWN_BRANCH_SENTINEL;

      let source: { delta: Uint8Array; fullState: Uint8Array | null; requireSameLineage?: boolean };
      let tokenBranch = branch;
      let tokenBacked: boolean;
      const buffered = this.bufferedUpdates.get(docName);
      if (buffered !== undefined) {
        source = buffered;
        tokenBranch = buffered.branch;
        tokenBacked = buffered.durable;
      } else {
        try {
          entry.replayLookup = readReplayOutboxEntry({
            branch,
            docName,
            storageScope: this.storage?.scope,
          });
          const durable = await entry.replayLookup;
          if (durable === null) {
            replayCannotChangeDocument();
            return;
          }
          source = durable;
          tokenBacked = true;
        } catch (err: unknown) {
          entry.retryReplayLookup = () => resumeReplay();
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-outbox-read-failed',
            ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
            ...this.outboxFailureFields(err),
          });
          return;
        } finally {
          delete entry.replayLookup;
        }
      }

      const expected: ReplayOutboxEntry | undefined =
        source.fullState === null
          ? undefined
          : {
              delta: source.delta,
              fullState: source.fullState,
              ...(source.requireSameLineage === true ? { requireSameLineage: true } : {}),
            };
      if (source.fullState !== null) {
        const scratch = new Y.Doc();
        try {
          let decoded = false;
          try {
            Y.applyUpdate(scratch, source.fullState);
            decoded = true;
          } catch (error) {
            if (source.requireSameLineage) throw error;
          }
          const oldEpoch = scratch.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
          const liveEpoch = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
          if (
            decoded &&
            ((source.requireSameLineage && typeof oldEpoch !== 'string') ||
              (typeof oldEpoch === 'string' && oldEpoch !== liveEpoch))
          ) {
            await preserveDocument(
              this.recoveryScope(),
              docName,
              tokenBranch,
              undefined,
              scratch,
              document.getText('source').toString(),
              true,
              'document-changed',
              selectionFromDelta(scratch, source.delta, document),
            );
            const took = await consumeReplayOutboxEntry(
              { branch: tokenBranch, docName, ...this.recoveryScope() },
              undefined,
              expected,
            );
            this.bufferedUpdates.delete(docName);
            if (typeof took === 'object') return runReplay();
            return;
          }
        } finally {
          scratch.destroy();
        }
      }
      let replayBackups: RecoveredEdit[] = [];
      if (tokenBacked && source.fullState !== null) {
        const scratch = new Y.Doc();
        try {
          let decoded = false;
          try {
            Y.applyUpdate(scratch, source.fullState);
            decoded = true;
          } catch (error) {
            if (source.requireSameLineage) throw error;
          }
          if (decoded)
            replayBackups = await preserveDocument(
              this.recoveryScope(),
              docName,
              tokenBranch,
              undefined,
              scratch,
              undefined,
              false,
              undefined,
              selectionFromDelta(scratch, source.delta, document),
            );
        } finally {
          scratch.destroy();
        }
      }
      const finishReplay = async () => {
        if (replayBackups.length === 0) return;
        await pendingClearForDocName;
        await entry.persistenceAttachTask;
        if (entry.kind === 'active' && entry.persistence !== null) {
          try {
            await entry.persistence.whenSynced;
            await entry.persistence.flushFullState();
            for (const edit of replayBackups)
              await removeRecoveredEdit(this.recoveryScope(), edit.id);
            return;
          } catch (error) {
            console.warn('[Recovery] replay cache flush failed', error);
          }
        }
        for (const edit of replayBackups) showRecoveredEdit(this.recoveryScope(), edit);
      };
      let rowLeft = false;
      if (tokenBacked) {
        const current = () => entry.kind === 'active' && this.entries.get(docName) === entry;
        const claimFailed = (err: unknown) =>
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-outbox-consume-failed',
            ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
            ...this.outboxFailureFields(err),
          });
        let claimed: boolean | ReplayOutboxEntry;
        try {
          claimed = await consumeReplayOutboxEntry(
            { branch: tokenBranch, docName, storageScope: this.storage?.scope },
            current,
            expected,
          );
        } catch (err: unknown) {
          claimFailed(err);
          const late =
            err instanceof ReplayOutboxTimeoutError && !err.withdraw()
              ? await err.outcome.then(
                  (took) => (took === true || took === false ? took : undefined),
                  (lateErr: unknown) => {
                    claimFailed(lateErr);
                    return undefined;
                  },
                )
              : undefined;
          if (late === undefined) {
            entry.retryReplayLookup = () => resumeReplay();
            return;
          }
          claimed = late;
        }
        if (typeof claimed === 'object' && current()) {
          if (
            (expected !== undefined && sameReplayLineage(claimed, expected)) ||
            updateAlreadyIn(provider.document, source.delta)
          ) {
            this.bufferedUpdates.delete(docName);
            return runReplay();
          }
          rowLeft = true;
        } else if (claimed !== true) {
          if (!current()) {
            this.emitStructuredClientRecoveryEvent({
              event: 'ok-buffer-replay-abandoned',
              ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
              reason: 'entry-replaced-without-claim',
              replayByteLength: source.delta.byteLength,
            });
            return;
          }
          this.bufferedUpdates.delete(docName);
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-superseded',
            ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
            reason: 'claimed-by-another-tab',
          });
          return;
        }
      }
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) {
        let kept: RecoveredEdit[] = [];
        let keptWhole = false;
        if (source.fullState !== null) {
          const scratch = new Y.Doc();
          try {
            Y.applyUpdate(scratch, source.fullState);
            const selection = selectionFromDelta(scratch, source.delta, document);
            kept = await preserveDocument(
              this.recoveryScope(),
              docName,
              tokenBranch,
              undefined,
              scratch,
              undefined,
              true,
              undefined,
              selection,
            );
            keptWhole = kept.length > 0 && everyEditedFormHasText(scratch, selection);
          } finally {
            scratch.destroy();
          }
        }
        const keptAs = keptWhole
          ? 'recovered-edit'
          : tokenBacked && source.fullState !== null
            ? await this.returnClaimedReplay(
                { branch: tokenBranch, docName, storageScope: this.storage?.scope },
                {
                  delta: source.delta,
                  fullState: source.fullState,
                  ...(source.requireSameLineage === true ? { requireSameLineage: true } : {}),
                },
              )
            : 'nothing';
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-abandoned',
          ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
          reason: 'entry-replaced-during-consume',
          keptAs,
          replayByteLength: source.delta.byteLength,
        });
        return;
      }

      try {
        const contentApplied =
          !source.requireSameLineage &&
          source.fullState !== null &&
          !updateAlreadyIn(provider.document, source.delta) &&
          this.replayBufferedContent(docName, provider, source.fullState);
        if (!contentApplied) Y.applyUpdate(provider.document, source.delta, TAB_REPLAY_ORIGIN);
        this.bufferedUpdates.delete(docName);
        if (!rowLeft) replayCannotChangeDocument();
        await finishReplay();
        if (!contentApplied)
          this.emitStructuredClientBreadcrumb({
            event: 'ok-pool-buffer-replay-delta-applied',
            docName,
            deltaBytes: source.delta.byteLength,
          });
      } catch (err: unknown) {
        for (const edit of replayBackups) showRecoveredEdit(this.recoveryScope(), edit);
        const errorName = err instanceof Error ? err.name : 'non-error-throw';
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-failed',
          ...this.recoveryTelemetryBase(docName, staleClaimAtReplayInstall),
          replayByteLength: source.delta.byteLength,
          errorName,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
      if (rowLeft) await runReplay();
    };
    const resumeReplay = (): void => {
      delete entry.retryReplayLookup;
      if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
      provider.on('synced', onSyncedReplay);
      if (provider.synced) onSyncedReplay();
    };
    const onSyncedReplay = (): void => {
      if (this.session.isDocumentFragmentSyncDeferred(provider)) return;
      provider.off('synced', onSyncedReplay);
      this.replaysThatCanChangeDocument.add(provider);
      const departure = this.homeDepartures.values().next().value;
      if (departure !== undefined) {
        departure.addEventListener('abort', resumeReplay, { once: true });
        return;
      }
      this.providersReplaying.add(provider);
      void runReplay()
        .catch((err: unknown) => {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-unexpected-error',
            ...this.recoveryTelemetryBase(docName),
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          this.providersReplaying.delete(provider);
          replayCannotChangeDocument();
          this.emitUnsyncedWork();
        });
    };
    provider.on('synced', onSyncedReplay);

    this._entries.set(docName, entry);
    this.pendingDocumentSync?.track(entry);
    let persistedRevision = 0;
    let reportedRevision = -1;
    const onDocumentUpdate = (
      update: Uint8Array,
      origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ): void => {
      if (transaction.local) localRevision += 1;
      if (origin !== provider && !transaction.local && incomingServerDoc !== null) {
        const hydrated = Y.decodeUpdate(update);
        if (
          hydrated.structs.some((struct) => struct.id.client !== provider.document.clientID) ||
          [...hydrated.ds.clients.keys()].some((client) => client !== provider.document.clientID)
        ) {
          incomingServerDoc.destroy();
          incomingServerDoc = null;
        }
      }
    };
    provider.document.on('update', onDocumentUpdate);
    const markUnsentDeletions = (transaction: Y.Transaction): void => {
      if (transaction.origin === provider || entry.kind !== 'active') return;
      if (transaction.origin === TAB_REPLAY_ORIGIN) entry.replayAwaitingReceipt = true;
      entry.deletionReceipts ??= new DocumentDeletionReceipts();
      entry.deletionReceipts.record(transaction);
    };
    provider.document.on('afterTransaction', markUnsentDeletions);
    provider.on('destroy', () => {
      provider.document.off('update', onDocumentUpdate);
      provider.document.off('afterTransaction', markUnsentDeletions);
      provider.off('message', onServerStateVector);
      provider.off('message', onServerMessage);
      provider.off('message', onServerSnapshot);
      provider.off('stateless', onDocumentSaveNotice);
      incomingServerDoc?.destroy();
      incomingServerDoc = null;
    });
    const managed = manageCollaborationProvider(provider, {
      prepareDocumentReceipt: (update) => {
        const decoded = Y.decodeUpdate(update);
        const ranges = updateRanges(decoded.structs);
        return {
          applied: () => {
            if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return;
            entry.serverHeldClocks ??= new Map();
            advanceHeldClocks(entry.serverHeldClocks, ranges);
            entry.deletionReceipts ??= new DocumentDeletionReceipts();
            entry.deletionReceipts.confirm(decoded.ds);
            this.runHeldWritesIfLocalEditsReachedServer(entry);
            this.emitCommitted(docName);
          },
        };
      },
      forceSyncInterval: FORCE_SYNC_INTERVAL_MS,
      canResume: () => this.canResumeDocument(docName),
      canForceSync: resyncWhenDue(
        provider,
        () =>
          this.pendingDocumentSync === null ||
          (this.canResumeDocument(docName) &&
            provider.configuration.websocketProvider.shouldConnect),
        () => provider.configuration.websocketProvider.lastMessageReceived,
        { eventDriven: () => this.session.liveness.enabled },
      ),
      prepareSuspend: async () => {
        if (entry.kind !== 'active' || this.entries.get(docName) !== entry) return true;
        if (this.mismatchInFlight !== null || this.pendingClears.has(docName)) return false;
        if (localRevision === persistedRevision) return true;
        const revision = localRevision;
        if (entry.persistence === null) return false;
        try {
          await entry.persistence.flushFullState();
          persistedRevision = revision;
          return persistedRevision === localRevision;
        } catch (error) {
          if (reportedRevision !== revision) {
            reportedRevision = revision;
            this.emitStructuredClientRecoveryEvent({
              event: 'ok-pool-suspend-save-failed',
              ...this.recoveryTelemetryBase(docName),
              errorName: error instanceof Error ? error.name : 'non-error-throw',
            });
          }
          return false;
        }
      },
      canSuspend: () =>
        !this.pendingDocumentSync?.isDraining(docName) &&
        localRevision === persistedRevision &&
        this.mismatchInFlight === null &&
        !this.pendingClears.has(docName),
      onSuspend: () => {
        if (entry.pendingRecycleTimer) clearTimeout(entry.pendingRecycleTimer);
        entry.pendingRecycleTimer = null;
        entry.syncState = 'suspended';
        const fallback = entry.onRedirectUnavailable;
        delete entry.onRedirectUnavailable;
        if (fallback !== undefined)
          queueMicrotask(() => {
            if (this.entries.get(docName) === entry && entry.syncState === 'suspended') fallback();
          });
        this.notify();
      },
      onResume: () => {
        entry.syncState = 'connecting';
        this.notify();
      },
      onSubscriptionEnd: () => {
        if (!this.disposed) this.emitUnsyncedWork();
      },
    });
    this.managedProviders.set(provider, managed);
    this.reconcileSubscriptions();
    this.touch(docName);
    this.notify();

    if (persistence !== null) this.scheduleCacheBackfill(entry, persistence);

    if (
      persistence === null &&
      persistenceServerInstanceId !== null &&
      persistenceServerInstanceId.length > 0
    )
      void this.attachPersistenceOnceCleared(
        entry,
        persistenceServerInstanceId,
        pendingClearForDocName,
      );

    const openMountId = getMountId(docName);
    if (openMountId !== undefined) {
      emitColdMountChild(
        openMountId,
        'ok.provider-pool.open',
        { 'doc.name': docName },
        openStartMs,
        Date.now(),
      );
    }

    return entry;
  }

  private attachDeferredPersistenceForEntry(
    entry: ActivePoolEntry,
    serverInstanceId: string,
  ): Promise<void> {
    const current = this._entries.get(entry.docName);
    if (current !== entry || current.kind !== 'active' || current.persistence !== null) {
      return Promise.resolve();
    }
    return this.validateStoredStateThenAttach(current, serverInstanceId);
  }

  private attachPersistenceOnceCleared(
    entry: ActivePoolEntry,
    serverInstanceId: string,
    pendingClear: Promise<void> | undefined,
  ): Promise<void> {
    if (pendingClear === undefined)
      return this.validateStoredStateThenAttach(entry, serverInstanceId);
    return pendingClear.then(
      () => this.attachDeferredPersistenceForEntry(entry, serverInstanceId),
      (err: unknown) => {
        console.warn(
          JSON.stringify({
            event: 'ok-pool-deferred-persistence-attach-skipped',
            docName: entry.docName,
            reason: 'pending-clear-failed',
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      },
    );
  }

  keepUnsentEditsForNextServer(): Promise<void> {
    this.handleServerInstanceMismatch(this.learnedServerInstanceId());
    return this.awaitMismatchSettled();
  }

  private learnedServerInstanceId(): string | null {
    const learned = this.cachedServerInstanceId;
    return learned !== null && learned.length > 0 ? learned : null;
  }

  private handleServerInstanceMismatch(staleClaimedServerInstanceId: string | null): void {
    if (staleClaimedServerInstanceId !== null) {
      if (this.handledStaleClaims.has(staleClaimedServerInstanceId)) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-mismatch-transition-deduped',
          reason: 'claim-already-handled',
          staleClaim: staleClaimedServerInstanceId,
        });
        return;
      }
      this.handledStaleClaims.add(staleClaimedServerInstanceId);
      if (this.cachedServerInstanceId === staleClaimedServerInstanceId) {
        this.cachedServerInstanceId = null;
      }
    }
    if (this.mismatchInFlight !== null) {
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-mismatch-transition-deduped',
        reason: 'recycle-in-flight',
        ...(staleClaimedServerInstanceId === null
          ? {}
          : { staleClaim: staleClaimedServerInstanceId }),
        inflightForClaim: this.recoveryMismatchStaleClaim ?? '',
      });
      return;
    }

    this.recoveryMismatchStaleClaim =
      staleClaimedServerInstanceId !== null && staleClaimedServerInstanceId.length > 0
        ? staleClaimedServerInstanceId
        : undefined;

    const snapshot = this.entriesOutsideCreateHolds();
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-mismatch-recycle-begin',
      entryCount: snapshot.length,
      branch: UNKNOWN_BRANCH_SENTINEL,
    });
    const startedAt = Date.now();
    const recoveryBranch = UNKNOWN_BRANCH_SENTINEL;
    const outboxWrites: Promise<void>[] = [];
    const recoveryActiveDocName = this.activeDocName;
    const activeRecoveryDocNames =
      recoveryActiveDocName !== null &&
      snapshot.some(
        ([docName, poolEntry]) => docName === recoveryActiveDocName && poolEntry.kind === 'active',
      )
        ? [recoveryActiveDocName]
        : [];

    const telemetryDocName =
      recoveryActiveDocName ??
      snapshot.find(([, poolEntry]) => poolEntry.kind === 'active')?.[0] ??
      '';
    if (telemetryDocName.length > 0) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-cache-epoch-mismatch',
        ...this.recoveryTelemetryBase(telemetryDocName),
      });
    }

    this.beginServerRestartRecovery(activeRecoveryDocNames, startedAt);
    for (const [docName, poolEntry] of snapshot) {
      if (poolEntry.kind === 'active' && !activeRecoveryDocNames.includes(docName)) {
        invalidateSyncPromise(docName);
      }
    }

    for (const [docName, poolEntry] of snapshot) {
      if (poolEntry.kind !== 'active') continue;
      const baseline = poolEntry.lastDiskAckedSV ?? poolEntry.lastServerSyncedSV;
      if (baseline === null) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-skipped-no-baseline',
          ...this.recoveryTelemetryBase(docName),
          reason: 'no-disk-ack-or-server-sync-vector',
        });
        continue;
      }
      const unsynced = computeUnsyncedUpdate(poolEntry.provider.document, baseline);
      if (unsynced.byteLength > MAX_BUFFER_BYTES) {
        mark('ok/pool/buffer-overflow', { docName, bytes: unsynced.byteLength });
        continue;
      }
      if (unsynced.byteLength > 0) {
        const fullState = Y.encodeStateAsUpdate(poolEntry.provider.document);
        const fullStateForBuffer = fullState.byteLength > MAX_BUFFER_BYTES ? null : fullState;
        const buffered: BufferedReplayUpdate = {
          delta: unsynced,
          fullState: fullStateForBuffer,
          branch: recoveryBranch,
          durable: false,
        };
        this.bufferedUpdates.set(docName, buffered);
        if (fullStateForBuffer !== null && this.storage !== undefined) {
          outboxWrites.push(
            writeReplayOutboxEntry(
              {
                branch: recoveryBranch,
                docName,
                storageScope: this.storage.scope,
              },
              { delta: unsynced, fullState: fullStateForBuffer },
            )
              .then((persisted) => {
                if (persisted) buffered.durable = true;
                else {
                  this.emitStructuredClientRecoveryEvent({
                    event: 'ok-buffer-replay-outbox-unavailable',
                    ...this.recoveryTelemetryBase(docName),
                    reason: 'indexeddb-databases-unsupported',
                  });
                }
              })
              .catch((err: unknown) => {
                this.emitStructuredClientRecoveryEvent({
                  event: 'ok-buffer-replay-outbox-write-failed',
                  ...this.recoveryTelemetryBase(docName),
                  ...this.outboxFailureFields(err),
                });
              }),
          );
        }
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-mismatch-buffer-captured',
          docName,
          deltaBytes: unsynced.byteLength,
          fullStateBytes: fullStateForBuffer === null ? 0 : fullStateForBuffer.byteLength,
        });
      }
    }

    const toClear: { docName: string; persistence: ClientPersistenceProvider }[] = [];
    for (const [docName, poolEntry] of snapshot) {
      if (poolEntry.kind !== 'active') continue;
      if (poolEntry.persistence === null) continue;
      toClear.push({ docName, persistence: poolEntry.persistence });
    }

    const whileShown = getBrainScopeSignal();
    const preserveRestartSnapshot = async () => {
      while (true) {
        const observed = new Map<PoolEntry, Uint8Array>();
        for (const [docName, entry] of this.entriesOutsideCreateHolds()) {
          if (entry.kind !== 'active') continue;
          await this.keepRestartEdits(docName, entry, whileShown);
          observed.set(entry, Y.encodeStateAsUpdate(entry.provider.document));
        }
        if (
          this.entriesOutsideCreateHolds().every(([, entry]) => {
            if (entry.kind !== 'active') return true;
            const previous = observed.get(entry);
            const current = Y.encodeStateAsUpdate(entry.provider.document);
            return (
              previous !== undefined &&
              previous.length === current.length &&
              current.every((byte, index) => byte === previous[index])
            );
          })
        )
          return;
      }
    };
    const runClearsAndRecycle = (): Promise<void> => {
      const clears: { docName: string; promise: Promise<void> }[] = toClear.map(
        ({ docName, persistence }) => ({
          docName,
          promise: this.withClearDataTimeout(docName, persistence.clearData()),
        }),
      );
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-mismatch-clears-begin',
        count: clears.length,
      });
      return Promise.allSettled(clears.map((c) => c.promise)).then(async (results) => {
        await preserveRestartSnapshot();
        const failed: string[] = [];
        const cleared: string[] = [];
        let sawClearTimeout = false;
        results.forEach((result, i) => {
          const row = clears[i];
          if (!row) return;
          const docName = row.docName;
          if (result.status === 'rejected') {
            failed.push(docName);
            const isClearTimeout = result.reason instanceof ClientPersistenceClearTimeoutError;
            if (isClearTimeout) {
              sawClearTimeout = true;
            }
            if (isClearTimeout) {
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-client-cache-clear-failed',
                ...this.recoveryTelemetryBase(docName),
                failureKind: 'timeout',
              });
            } else {
              const errorName = result.reason instanceof Error ? result.reason.name : 'unknown';
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-client-cache-clear-failed',
                ...this.recoveryTelemetryBase(docName),
                failureKind: 'rejected',
                errorName,
                errorMessage:
                  result.reason instanceof Error ? result.reason.message : String(result.reason),
              });
            }
          } else {
            cleared.push(docName);
          }
        });
        const reconnectDocNames = cleared.filter((docName) => docName === recoveryActiveDocName);
        if (failed.length > 0) {
          const failureReason: 'clear-data-failed' | 'clear-data-timeout' = sawClearTimeout
            ? 'clear-data-timeout'
            : 'clear-data-failed';
          console.warn(
            JSON.stringify({
              event: 'ok-mismatch-recycle-partial-clears-failed',
              failedDocs: failed,
              clearedDocs: cleared,
            }),
          );
          this.enterServerRestartReconnect(reconnectDocNames, failed, startedAt, failureReason);
          for (const docName of cleared) {
            this.recycleDisconnectedEntry(docName, false);
          }
          return;
        }
        this.enterServerRestartReconnect(reconnectDocNames, [], startedAt, 'clear-data-failed');
        this.recycleAllEntries(false);
      });
    };
    const inflight: Promise<void> = Promise.allSettled(outboxWrites)
      .then(async () => {
        await preserveRestartSnapshot();
        await runClearsAndRecycle();
      })
      .catch((error: unknown) => {
        console.warn('[Recovery] server restart cleanup refused', error);
      })
      .finally(() => {
        if (this.mismatchInFlight === inflight) {
          this.mismatchInFlight = null;
          this.handledStaleClaims.clear();
        }
      });
    this.mismatchInFlight = inflight;
  }

  private replayBufferedContent(
    docName: string,
    provider: HocuspocusProvider,
    fullState: Uint8Array,
  ): boolean {
    const replica = new Y.Doc();
    try {
      Y.applyUpdate(replica, fullState);
      const oursYtext = replica.getText('source').toString();
      const fragJson = yXmlFragmentToProseMirrorRootNode(
        replica.getXmlFragment('default'),
        getEditorSchema(),
      ).toJSON();
      const mdMgr = new MarkdownManager({ extensions: sharedExtensions });
      const oursFragBody = mdMgr.serialize(fragJson);
      const { body: oursYtextBody } = stripFrontmatter(oursYtext);
      const theirs = provider.document.getText('source').toString();
      const { body: theirsBody } = stripFrontmatter(theirs);
      const theirsNorm = normalizeBridge(theirsBody);
      const ytextClean =
        normalizeBridge(oursYtextBody) === theirsNorm && !addsBlankLines(theirsBody, oursYtextBody);
      const fragClean =
        normalizeBridge(oursFragBody) === theirsNorm && !addsBlankLines(theirsBody, oursFragBody);
      if (ytextClean && fragClean) return true;
      const written = ytextClean
        ? replica.getXmlFragment('default')
        : fragClean
          ? replica.getText('source')
          : null;
      let ours: string;
      if (written !== null && !liveDeletedShownText(written, provider.document)) {
        ours = ytextClean ? composeWithSourceHead(oursYtext, oursFragBody).md : oursYtext;
      } else {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-diverged',
          ...this.recoveryTelemetryBase(docName),
        });
        return false;
      }
      if (ours !== theirs) {
        const maxScan = Math.min(ours.length, theirs.length);
        let prefix = 0;
        while (prefix < maxScan && ours[prefix] === theirs[prefix]) prefix += 1;
        let suffix = 0;
        while (
          suffix < maxScan - prefix &&
          ours[ours.length - 1 - suffix] === theirs[theirs.length - 1 - suffix]
        ) {
          suffix += 1;
        }
        const ytext = provider.document.getText('source');
        provider.document.transact(() => {
          ytext.delete(prefix, theirs.length - prefix - suffix);
          ytext.insert(prefix, ours.slice(prefix, ours.length - suffix));
        }, TAB_REPLAY_ORIGIN);
      }
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-content-applied',
        ...this.recoveryTelemetryBase(docName),
        surface: ytextClean ? 'fragment' : 'ytext',
      });
      return true;
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-content-failed',
        ...this.recoveryTelemetryBase(docName),
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      replica.destroy();
    }
  }

  awaitMismatchSettled(): Promise<void> {
    return this.mismatchInFlight ?? Promise.resolve();
  }

  isMismatchRecycleInFlight(): boolean {
    return this.mismatchInFlight !== null;
  }

  recycleAllEntries(preserve = true): void {
    const docNames = this.entriesOutsideCreateHolds().map(([docName]) => docName);
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-recycle-all',
      count: docNames.length,
    });
    for (const docName of docNames) {
      this.recycleDisconnectedEntry(docName, preserve);
    }
  }

  prewarm(docName: string, backgroundOnly = false): PoolEntry | null {
    if (isSystemDoc(docName)) return null;
    const existing = this.entries.get(docName);
    if (existing) {
      return existing;
    }
    const entry = this.open(docName, backgroundOnly);
    if (!entry) return null;
    const idx = this.lruOrder.indexOf(docName);
    if (idx !== -1) {
      this.lruOrder.splice(idx, 1);
      this.lruOrder.unshift(docName);
    }
    return entry;
  }

  async cacheDocumentForOffline(
    docName: string,
    timeoutMs = 20_000,
  ): Promise<'cached' | 'skipped' | 'deferred' | 'failed' | 'redirected'> {
    if (this.accountId === undefined || this.storage === undefined || isSystemDoc(docName))
      return 'skipped';
    if (this.lifecycle.isSuspended) return 'deferred';
    if (
      this.mismatchInFlight !== null ||
      this.pendingClears.has(docName) ||
      this.pendingRenames.has(docName)
    )
      return 'deferred';
    let existing = this._entries.get(docName);
    if (existing !== undefined && !existing.backgroundOnly) return 'skipped';
    if (this.offlineCacheDocName !== null || this.pendingDocumentSync?.reservePendingDrain())
      return 'deferred';
    existing = this._entries.get(docName);
    if (
      existing === undefined &&
      this._entries.size >= this.effectiveCapacity() &&
      !this.evictLru()
    )
      return 'deferred';
    this.offlineCacheDocName = docName;
    try {
      this.reconcileSubscriptions();
      return await this.downloadOfflineDocument(docName, existing, timeoutMs);
    } finally {
      this.offlineCacheDocName = null;
      this.reconcileSubscriptions();
      this.pendingDocumentSync?.wake();
    }
  }

  private async downloadOfflineDocument(
    docName: string,
    existing: PoolEntry | undefined,
    timeoutMs: number,
  ): Promise<'cached' | 'failed' | 'redirected'> {
    const entry = existing ?? this.prewarm(docName, true);
    if (entry?.kind !== 'active') return 'failed';
    const redirectsBefore = this.redirectCounts.get(entry) ?? 0;
    let serverSynced = entry.syncState === 'synced';
    const onSynced = ({ state }: { state: boolean }) => {
      serverSynced ||= state;
    };
    entry.provider.on('synced', onSynced);
    const deadline = Date.now() + timeoutMs;
    try {
      while (!(serverSynced && entry.persistence !== null)) {
        if ((this.redirectCounts.get(entry) ?? 0) > redirectsBefore) return 'redirected';
        if (this._entries.get(docName) !== entry || entry.kind !== 'active') return 'failed';
        if (Date.now() > deadline) {
          this.releaseOfflineCacheEntry(docName, entry);
          return 'failed';
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      entry.provider.off('synced', onSynced);
    }
    const persistence = entry.persistence;
    try {
      await persistence.whenSynced;
      await persistence.flushFullState();
    } catch {
      this.releaseOfflineCacheEntry(docName, entry);
      return 'failed';
    }
    this.releaseOfflineCacheEntry(docName, entry);
    return 'cached';
  }

  private releaseOfflineCacheEntry(docName: string, entry: PoolEntry): void {
    if (this._entries.get(docName) !== entry || entry.kind !== 'active') return;
    if (!entry.backgroundOnly || this.isProtected(docName)) return;
    if (this.hasPendingEdits(entry) || this.pendingDocumentSync?.isDraining(docName)) return;
    this.close(docName);
  }

  localDocumentId(docName: string): string | null {
    return this.documentIdForCopy(docName, this.getRecordedLineage(docName));
  }

  private documentIdForCopy(docName: string, lineage: LineageRecord | null): string | null {
    const entry = this.entries.get(docName);
    if (entry?.kind !== 'active') return lineage?.documentId ?? null;
    const doc = entry.provider.document;
    return (
      this.createdDocumentIds.get(doc) ?? documentLineageId(doc) ?? lineage?.documentId ?? null
    );
  }

  private async savedDocumentId(
    docName: string,
    serverInstanceId: string | null,
  ): Promise<string | null> {
    const key = { ...this.recoveryScope(), branch: UNKNOWN_BRANCH_SENTINEL, docName };
    try {
      const fullState =
        this.bufferedUpdates.get(docName)?.fullState ??
        (await readReplayOutboxEntry(key))?.fullState;
      if (fullState !== undefined) {
        const copy = new Y.Doc();
        try {
          Y.applyUpdate(copy, fullState);
          return documentLineageId(copy);
        } finally {
          copy.destroy();
        }
      }
      if (serverInstanceId === null) return null;
      const stored = await readStoredDocument({ ...key, serverInstanceId });
      if (stored === null) return null;
      try {
        return documentLineageId(stored.document);
      } finally {
        stored.document.destroy();
      }
    } catch (error) {
      console.warn('[ProviderPool] reading saved document identity failed', error);
      return null;
    }
  }

  async localDocumentIds(folders: readonly string[]): Promise<ReadonlyMap<string, string | null>> {
    const names = new Set<string>();
    const instance = this.persistenceInstanceId();
    if (this.storage !== undefined && canListStoredDatabases()) {
      const branch = UNKNOWN_BRANCH_SENTINEL;
      const scope = this.storage.scope;
      const inventories = await Promise.allSettled([
        instance === null
          ? []
          : listDocumentCopyNames(
              scope,
              branch,
              this.accountId === undefined ? instance : undefined,
            ),
        listReplayOutboxNames(scope, branch),
      ]);
      for (const inventory of inventories) {
        if (inventory.status === 'rejected') {
          console.warn('[ProviderPool] listing saved documents failed', inventory.reason);
          continue;
        }
        for (const name of inventory.value) names.add(name);
      }
    }
    for (const name of this.entries.keys()) names.add(name);
    for (const name of this.bufferedUpdates.keys()) names.add(name);
    for (const name of this.pendingDocumentSync?.pendingDocNames() ?? []) names.add(name);
    const stored = this.readStoredLineages();
    const ids = new Map<string, string | null>();
    for (const name of names) {
      if (!folders.some((folder) => name.startsWith(`${folder}/`))) continue;
      const id =
        this.documentIdForCopy(name, this.getRecordedLineage(name, stored)) ??
        (await this.savedDocumentId(name, instance));
      const saved = stored.get(name)?.documentId;
      ids.set(name, saved && saved !== id ? null : id);
    }
    return ids;
  }

  async listLocalCopies(): Promise<Set<string>> {
    if (this.accountId === undefined || this.storage === undefined || !canListStoredDatabases())
      return new Set();
    const branch = UNKNOWN_BRANCH_SENTINEL;
    const stored = this.readStoredLineages();
    return new Set(
      (await listDocumentCopyNames(this.storage.scope, branch)).filter(
        (docName) => this.getRecordedLineage(docName, stored) !== null,
      ),
    );
  }

  close(docName: string, preserve = true): void {
    const entry = this.entries.get(docName);
    if (!entry) return;
    const held = this.pagesAwaitingCreate.get(docName);
    if (held?.create === 'refused') {
      this.abandonAwaitingCreate(docName, 'refused-tab-closed');
      return;
    }
    if (held !== undefined) {
      held.tabClosed = true;
      if (this.activeDocName === docName) this.activeDocName = null;
      this.notify();
      return;
    }
    const stopForwarding = this.pagesMovedAway.get(docName);
    if (stopForwarding !== undefined) {
      stopForwarding();
      this.pagesMovedAway.delete(docName);
      forgetMovedArrivalPage(docName);
    }
    const beingSaved = this.copiesOfPagesBeingSaved.get(docName);
    this.copiesOfPagesBeingSaved.delete(docName);

    this.destroyEntry(
      entry,
      preserve && stopForwarding === undefined,
      beingSaved === undefined ? undefined : { copies: beingSaved, resume: undefined },
    );
    this._entries.delete(docName);
    this.lruOrder = this.lruOrder.filter((n) => n !== docName);

    if (this.activeDocName === docName) {
      this.activeDocName = null;
    }
    this.notify();
  }

  async closeAndClearPersistence(
    docName: string,
    reportClearFailure = false,
    reason: RecoveredEditReason = 'merge-unavailable',
  ): Promise<void> {
    try {
      await this.runCloseAndClearPersistence(docName, false, reason);
    } catch (error) {
      if (reportClearFailure || error instanceof RecoveryPreservationError) throw error;
    }
  }

  private async clearAndReopen(
    docName: string,
    wasActive: boolean,
    backgroundOnly = false,
    reason: RecoveredEditReason = 'document-changed',
    onFailure = (error: unknown) => console.warn('[Recovery] clear refused', error),
  ): Promise<void> {
    try {
      const entry = this.entries.get(docName);
      await this.runCloseAndClearPersistence(
        docName,
        false,
        reason,
        entry?.kind === 'active' ? entry.replacedLineage : undefined,
      );
      const reopened = this.open(docName, backgroundOnly);
      if (reopened !== null && wasActive && this.activeDocName === null) this.setActive(docName);
    } catch (error) {
      onFailure(error);
    }
  }

  private recoveryScope(): RecoveryScope {
    return {
      namespace: this.storageNamespace,
      accountId: this.accountId,
      storageScope: this.storage?.scope,
    };
  }

  private trackLocalCopy(entry: ActivePoolEntry, persistence: ClientPersistenceProvider): void {
    const ready = persistence.whenSynced.then(
      () => {
        if (
          this._entries.get(entry.docName) !== entry ||
          entry.kind !== 'active' ||
          entry.persistence !== persistence ||
          entry.hasSynced
        ) {
          return false;
        }
        if (entry.pendingBrainCopy) return true;
        if (entry.lineageEpochRecordAtOpen === null) return false;
        const doc = entry.provider.document;
        if (doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) !== entry.lineageEpochRecordAtOpen) {
          return false;
        }
        if (!hasMaterializedLocalContent(doc)) return false;
        entry.localLoadedSnapshot = Y.snapshot(doc);
        return true;
      },
      () => false,
    );
    registerLocalCopy(entry.docName, entry.provider, ready);
  }

  private hasLocalEditsBeforeFirstSync(
    entry: PoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return entry.localLoadedSnapshot
      ? !Y.equalSnapshots(Y.snapshot(doc), entry.localLoadedSnapshot)
      : hasMaterializedLocalContent(doc);
  }

  private hasPendingEdits(entry: PoolEntry, doc: Y.Doc = entry.provider.document): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      entry.kind === 'active' &&
      entry.hasSynced &&
      entry.serverHeldClocks !== undefined &&
      hasUnacknowledgedDiskEdits(entry, doc)
    )
      return true;
    if (!entry.hasSynced && entry.localLoadedSnapshot) {
      return this.hasLocalEditsBeforeFirstSync(entry, doc);
    }
    if (this.hasUncommittedEdits(entry, doc)) return true;
    return (
      entry.lastDiskAckedSV !== null &&
      Y.decodeUpdate(computeUnsyncedUpdate(doc, entry.lastDiskAckedSV)).structs.length > 0
    );
  }

  private hasUncommittedEdits(entry: PoolEntry, doc: Y.Doc = entry.provider.document): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      entry.kind === 'active' &&
      entry.hasSynced &&
      entry.serverHeldClocks !== undefined &&
      !this.serverCommittedDocumentContent(entry, doc)
    )
      return true;
    if (!entry.hasSynced && entry.localLoadedSnapshot) {
      return this.hasLocalEditsBeforeFirstSync(entry, doc);
    }
    return (
      entry.provider.unsyncedChanges > 0 || (!entry.hasSynced && hasMaterializedLocalContent(doc))
    );
  }

  private serverHoldsDocumentContent(
    entry: ActivePoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return (
      !hasUnacknowledgedDiskEdits(entry, doc) && this.serverCommittedDocumentContent(entry, doc)
    );
  }

  private serverCommittedDocumentContent(
    entry: ActivePoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return (
      entry.hasSynced &&
      (entry.serverHeldClocks === undefined
        ? entry.provider.unsyncedChanges === 0
        : !hasUnsentDocumentContent(
            doc,
            entry.serverHeldClocks,
            entry.deletionReceipts?.roots ?? new Set(),
          ))
    );
  }

  private serverHeldMarkdown(docName: string, reason: RecoveredEditReason): ReadonlySet<string> {
    const held = new Set<string>();
    for (const name of [docName, this.renameSources.get(docName)]) {
      const entry = name === undefined ? undefined : this.entries.get(name);
      if (entry?.kind !== 'active') continue;
      const serverHeld = this.serverHoldsDocumentContent(entry);
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-recovery-content-check',
        ...this.recoveryTelemetryBase(entry.docName),
        reason,
        proof: !serverHeld
          ? 'unconfirmed'
          : entry.serverHeldClocks === undefined
            ? 'acknowledged'
            : 'received',
        hasSynced: entry.hasSynced,
        unsyncedChanges: entry.provider.unsyncedChanges,
        ...(entry.serverHeldClocks === undefined
          ? {}
          : {
              unconfirmedInsertions: hasUnsentDocumentContent(
                entry.provider.document,
                entry.serverHeldClocks,
                new Set(),
              ),
            }),
        unconfirmedDeletions: (entry.deletionReceipts?.roots.size ?? 0) > 0,
        diskAcknowledgementPending: hasUnacknowledgedDiskEdits(entry),
        receiptOverflowed: this.session.documentReceiptsOverflowed(entry.provider),
      });
      if (serverHeld)
        for (const markdown of markdownForms(entry.provider.document)) held.add(markdown);
    }
    return held;
  }

  async preservePendingEdits(
    docName: string,
    reason: RecoveredEditReason = 'merge-unavailable',
    replacedLineage?: ReplacedLineage,
    clearedEntry?: PoolEntry,
  ): Promise<StoredCopyPreservation> {
    const entry = this.entries.get(docName);
    const serverHeld = this.serverHeldMarkdown(docName, reason);
    const page = entry?.kind === 'active' ? { entry, doc: entry.provider.document } : undefined;
    const editorKindAtStart = page?.entry.editorKind;
    const stateAtStart = page === undefined ? null : Y.encodeStateAsUpdate(page.doc);
    const copySelection = page === undefined ? undefined : recoveryCopySelection(page.entry);
    const branch =
      entry?.persistenceBranch ??
      this.bufferedUpdates.get(docName)?.branch ??
      UNKNOWN_BRANCH_SENTINEL;
    if (page !== undefined) {
      await localCopyLoadFailed(page.entry.persistence);
      await page.entry.serverSnapshotWrite;
    }
    const serverInstanceId = this.persistenceInstanceId();
    const keepsReplacedLineage = page !== undefined && replacedLineage !== undefined;
    let stored: Awaited<ReturnType<typeof readStoredDocument>> = null;
    if (serverInstanceId !== null) {
      try {
        stored = await readStoredDocument({
          branch,
          serverInstanceId,
          docName,
          ...this.recoveryScope(),
        });
      } catch (error) {
        if (
          keepsReplacedLineage ||
          this.bufferedUpdates.has(docName) ||
          (page !== undefined && this.hasPendingEdits(page.entry, page.doc))
        )
          throw error;
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-client-stored-copy-unreadable',
          ...this.recoveryTelemetryBase(docName),
          errorName: error instanceof Error ? error.name : 'non-error-throw',
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return 'stored-copy-unreadable';
      }
    }
    const preservePage = async () => {
      if (page === undefined) return;
      if (replacedLineage !== undefined) {
        await preserveReplacedLineage(
          this.recoveryScope(),
          docName,
          branch,
          editorKindAtStart,
          page.doc,
          replacedLineage,
          reason,
        );
      } else if (
        this.hasPendingEdits(page.entry, page.doc) &&
        !(
          page.entry.serverContentHash !== undefined &&
          (await documentContentHash(page.doc)) === (await page.entry.serverContentHash)
        ) &&
        !(await isServerSnapshot(page.doc, stored))
      ) {
        await preserveDocument(
          this.recoveryScope(),
          docName,
          branch,
          editorKindAtStart,
          page.doc,
          undefined,
          true,
          reason,
          recoveryCopySelection(page.entry),
          serverHeld,
        );
      }
    };
    try {
      await preservePage();
      if (
        !keepsReplacedLineage &&
        stored !== null &&
        !(await isServerSnapshot(stored.document, stored))
      ) {
        await preserveDocument(
          this.recoveryScope(),
          docName,
          branch,
          sameLineageEditorKind(page?.doc, stored.document, editorKindAtStart),
          stored.document,
          page !== undefined && (page.entry.hasSynced || page.entry.localLoadedSnapshot)
            ? page.doc.getText('source').toString()
            : undefined,
          true,
          reason,
          copySelection,
          serverHeld,
        );
      }
      const buffered = this.bufferedUpdates.get(docName);
      const durable = await readReplayOutboxEntry({ branch, docName, ...this.recoveryScope() });
      const fullState = buffered?.fullState ?? durable?.fullState;
      if (fullState !== null && fullState !== undefined) {
        const scratch = new Y.Doc();
        const renamedHeld = [clearedEntry, entry, this.entries.get(docName)].flatMap((candidate) =>
          candidate === undefined ? [] : [...(this.renamedSourceServerHeld.get(candidate) ?? [])],
        );
        try {
          Y.applyUpdate(scratch, fullState);
          await preserveDocument(
            this.recoveryScope(),
            docName,
            branch,
            sameLineageEditorKind(page?.doc, scratch, editorKindAtStart),
            scratch,
            undefined,
            true,
            reason,
            undefined,
            renamedHeld.length === 0 ? serverHeld : new Set([...serverHeld, ...renamedHeld]),
          );
        } finally {
          scratch.destroy();
        }
      }
      let preservedState = stateAtStart;
      while (page !== undefined && preservedState !== null) {
        const before = preservedState;
        const current = Y.encodeStateAsUpdate(page.doc);
        if (
          current.length === before.length &&
          current.every((byte, index) => byte === before[index])
        )
          break;
        if (this.entries.get(docName) === page.entry)
          return await this.preservePendingEdits(docName, reason, replacedLineage, clearedEntry);
        preservedState = current;
        await preservePage();
      }
    } finally {
      stored?.document.destroy();
    }
    return 'preserved';
  }

  renameAndClearPersistence(fromDocName: string, toDocName: string): Promise<void> {
    if (fromDocName === toDocName) return Promise.resolve();
    const inFlight = this.pendingRenames.get(fromDocName);
    if (inFlight !== undefined) return inFlight;
    const work = Promise.resolve().then(() =>
      this.executeRenameAndClearPersistence(fromDocName, toDocName),
    );
    this.pendingRenames.set(fromDocName, work);
    const finalize = () => {
      if (this.pendingRenames.get(fromDocName) === work) this.pendingRenames.delete(fromDocName);
    };
    void work.then(finalize, finalize);
    return work;
  }

  private async executeRenameAndClearPersistence(
    fromDocName: string,
    toDocName: string,
  ): Promise<void> {
    const entry = this.entries.get(fromDocName);
    const liveDoc = entry?.kind === 'active' ? entry.provider.document : null;
    const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
    let storedSourceServerHeld: ReadonlySet<string> | undefined;
    if (entry === undefined && !this.bufferedUpdates.has(fromDocName)) {
      const serverInstanceId = this.persistenceInstanceId();
      const stored =
        serverInstanceId === null
          ? null
          : await readStoredDocument({
              ...this.recoveryScope(),
              branch,
              serverInstanceId,
              docName: fromDocName,
            });
      const hasStoredSource = stored !== null;
      if (stored !== null && (await isServerSnapshot(stored.document, stored)))
        storedSourceServerHeld = markdownForms(stored.document);
      stored?.document.destroy();
      if (
        !hasStoredSource &&
        (await readReplayOutboxEntry({ ...this.recoveryScope(), branch, docName: fromDocName })) ===
          null
      )
        return;
    }
    if (this.activeDocName !== toDocName) {
      this.renameSources.set(toDocName, fromDocName);
      try {
        await this.runCloseAndClearPersistence(toDocName, false, 'document-changed');
      } finally {
        this.renameSources.delete(toDocName);
      }
    }
    await localCopyLoadFailed(entry?.persistence);
    const destination = this.entries.get(toDocName);
    const holdServerHeldSource = () => {
      if (destination === undefined || this.entries.get(toDocName) !== destination) return;
      const sourceServerHeld =
        entry?.kind === 'active' &&
        liveDoc !== null &&
        this.serverHoldsDocumentContent(entry, liveDoc)
          ? markdownForms(liveDoc)
          : storedSourceServerHeld;
      if (sourceServerHeld === undefined) return;
      const held = this.renamedSourceServerHeld.get(destination) ?? new Set<string>();
      for (const markdown of sourceServerHeld) held.add(markdown);
      this.renamedSourceServerHeld.set(destination, held);
    };
    const publish = (buffered: BufferedReplayUpdate | null) => {
      if (buffered === null) return;
      holdServerHeldSource();
      this.bufferedUpdates.set(toDocName, buffered);
    };
    holdServerHeldSource();
    const capture = () =>
      captureRenamedEdits({
        scope: this.recoveryScope(),
        branch,
        fromDocName,
        toDocName,
        serverInstanceId: this.persistenceInstanceId(),
        liveDoc,
        hasSynced: entry?.hasSynced ?? false,
        unsyncedChanges:
          entry !== undefined &&
          liveDoc !== null &&
          (entry.kind !== 'active' || this.hasPendingEdits(entry, liveDoc))
            ? 1
            : 0,
        bufferedState:
          this.bufferedUpdates.get(toDocName)?.fullState ??
          this.bufferedUpdates.get(fromDocName)?.fullState ??
          null,
        onServerHeldStoredSource: (forms) => {
          storedSourceServerHeld = forms;
          holdServerHeldSource();
        },
      });
    publish(await capture());
    await consumeReplayOutboxEntry({ ...this.recoveryScope(), branch, docName: fromDocName });
    publish(await capture());
    this.closingForRename.add(fromDocName);
    const sourceCleared = this.runCloseAndClearPersistence(fromDocName, true);
    this.closingForRename.delete(fromDocName);
    await sourceCleared;
    this.discardBufferedUpdate(fromDocName);
    this.deleteLineageRecord(fromDocName);
    this.deleteLineageRecord(toDocName);
    this.pendingDocumentSync?.remapDocument(fromDocName, toDocName);
  }

  private pendingDraftScope(): PendingDraftScope | null {
    const { accountId, storage } = this;
    if (accountId === undefined || storage === undefined) return null;
    return { accountId, storageScope: storage.scope };
  }

  private requirePendingDraftScope(): PendingDraftScope {
    const scope = this.pendingDraftScope();
    if (scope === null)
      throw new Error('Drafts kept on this device need an account-bound pool with storage');
    return scope;
  }

  private async holdDraftSync<T>(work: () => Promise<T>): Promise<T> {
    this.draftChangesInFlight++;
    try {
      return await work();
    } finally {
      this.draftChangesInFlight--;
      this.pendingDocumentSync?.wake();
    }
  }

  private draftInUnsettledMove(docName: string): boolean {
    const scope = this.pendingDraftScope();
    return scope !== null && draftsHeldByPendingMoves(scope).has(docName);
  }

  private async clearDraftCopy(
    scope: PendingDraftScope,
    branch: string,
    docName: string,
  ): Promise<void> {
    if (this.entries.has(docName)) this.close(docName, false);
    const clearing = clearAccountBoundCopy({ ...scope, branch, docName });
    try {
      await this.withClearDataTimeout(docName, clearing);
    } catch (error) {
      void clearing.then(
        () => this.settleInterruptedDraftMoves(),
        (lateError: unknown) =>
          console.warn('[ProviderPool] clearing a draft copy failed after it timed out', {
            storageScope: scope.storageScope,
            branch,
            docName,
            error: lateError,
          }),
      );
      throw error;
    }
  }

  private settleInterruptedDraftMoves(): void {
    const scope = this.pendingDraftScope();
    if (scope === null || this.disposed || this.readOnlyDocument !== undefined) return;
    if (!recordsPendingDraftMoves(scope)) return;
    void withPendingDrafts(scope, () =>
      !this.disposed && recordsPendingDraftMoves(scope)
        ? this.holdDraftSync(async () => {
            const left = draftsLeftByPendingMoves(scope);
            for (const change of draftChangesDecidedByPendingMoves(scope))
              this.onDraftChange?.(change);
            await settlePendingDraftMoves(scope, (branch, docName) =>
              this.clearDraftCopy(scope, branch, docName),
            );
            for (const docName of left) this.pendingDocumentSync?.releaseDocument(docName);
          })
        : Promise.resolve(),
    ).catch((error: unknown) =>
      console.warn('[ProviderPool] settling interrupted draft moves failed', {
        storageScope: scope.storageScope,
        error,
      }),
    );
  }

  private onDraftChange: ((change: Omit<PendingDraftChange, 'id'>) => void) | null = null;

  setOnDraftChange(handler: ((change: Omit<PendingDraftChange, 'id'>) => void) | null): void {
    this.onDraftChange = handler;
  }

  private onDraftChanged: DraftChangedElsewhereHandler | null = null;

  setOnDraftChangedElsewhere(handler: DraftChangedElsewhereHandler | null): void {
    this.onDraftChanged = handler;
  }

  private watchDraftsElsewhere(): () => void {
    const scope = this.pendingDraftScope();
    if (scope === null) return () => {};
    const stopMoves = watchPendingDraftMoves(scope, () => {
      if (!this.disposed) this.settleInterruptedDraftMoves();
    });
    const stopChanges = watchAnnouncedDraftChanges(scope, ({ fromDocName, toDocName }) => {
      if (this.disposed) return;
      const wasActive = this.activeDocName === fromDocName;
      this.onDraftChange?.({ fromDocName, toDocName });
      if (this.entries.has(fromDocName)) this.close(fromDocName, false);
      const record = pendingDocumentsOfDrafts(scope, UNKNOWN_BRANCH_SENTINEL);
      if (toDocName === null) dropPendingDocumentRecord(record, fromDocName);
      else movePendingDocumentRecord(record, fromDocName, toDocName);
      this.pendingDocumentSync?.draftChangedElsewhere({ fromDocName, toDocName });
      this.onDraftChanged?.({ fromDocName, toDocName, wasActive });
    });
    return () => {
      stopMoves();
      stopChanges();
    };
  }

  async renamePendingDraft(
    fromDocName: string,
    toDocName: string,
    retarget: () => void,
  ): Promise<void> {
    if (fromDocName === toDocName) return;
    const scope = this.requirePendingDraftScope();
    await this.holdDraftSync(async () => {
      const entry = this.entries.get(fromDocName);
      const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
      const move = { branch, fromDocName, toDocName };
      const failure = { storageScope: scope.storageScope, fromDocName, toDocName };
      beginPendingDraftMove(scope, move);
      try {
        const stored = await readAccountBoundState({ ...scope, branch, docName: fromDocName });
        const live = this.entries.get(fromDocName);
        const held = live?.kind === 'active' ? [Y.encodeStateAsUpdate(live.provider.document)] : [];
        const updates = stored === null ? held : [stored, ...held];
        const state = updates.length === 0 ? null : Y.mergeUpdates(updates);
        if (live !== undefined) this.close(fromDocName, false);
        if (state !== null)
          await writeAccountBoundCopy({ ...scope, branch, docName: toDocName }, state);
        this.onDraftChange?.({ fromDocName, toDocName });
        this.pendingDocumentSync?.remapDocument(fromDocName, toDocName);
        notePendingDraftCopied(scope, move);
      } catch (error) {
        console.warn('[ProviderPool] moving a draft failed before its new copy was complete', {
          ...failure,
          error,
        });
        await this.undoDraftMove(scope, move).catch((undoError: unknown) =>
          console.warn('[ProviderPool] undoing a failed draft move failed', {
            ...failure,
            error: undoError,
          }),
        );
        throw error;
      }
      announceDraftChange(scope, { fromDocName, toDocName });
      retarget();
      try {
        await this.clearDraftCopy(scope, branch, fromDocName);
      } catch (error) {
        console.warn('[ProviderPool] the old copy of a moved draft could not be cleared', {
          ...failure,
          error,
        });
        throw new PendingDraftCopyKeptError(fromDocName, toDocName, error);
      }
      finishPendingDraftMove(scope, move);
    });
  }

  private async undoDraftMove(scope: PendingDraftScope, move: PendingDraftMove): Promise<void> {
    await this.clearDraftCopy(scope, move.branch, move.toDocName);
    if (this.pendingDocumentSync?.pendingDocNames().includes(move.toDocName)) {
      this.onDraftChange?.({ fromDocName: move.toDocName, toDocName: move.fromDocName });
      this.pendingDocumentSync.remapDocument(move.toDocName, move.fromDocName);
    }
    finishPendingDraftMove(scope, move);
  }

  async discardPendingDraft(docName: string): Promise<void> {
    const scope = this.requirePendingDraftScope();
    await this.holdDraftSync(async () => {
      const branch = this.entries.get(docName)?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
      const discard = { branch, docName };
      beginPendingDraftDiscard(scope, discard);
      this.onDraftChange?.({ fromDocName: docName, toDocName: null });
      this.pendingDocumentSync?.forgetDocument(docName);
      announceDraftChange(scope, { fromDocName: docName, toDocName: null });
      try {
        await this.clearDraftCopy(scope, branch, docName);
      } catch (error) {
        console.warn('[ProviderPool] the copy of a discarded draft could not be cleared', {
          storageScope: scope.storageScope,
          docName,
          error,
        });
        throw new PendingDraftCopyKeptError(docName, null, error);
      }
      finishPendingDraftDiscard(scope, discard);
    });
  }

  private runCloseAndClearPersistence(
    docName: string,
    replayPreserved = false,
    reason: RecoveredEditReason = 'merge-unavailable',
    replacedLineage?: ReplacedLineage,
  ): Promise<void> {
    const inFlight = this.pendingClears.get(docName);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const {
      promise: work,
      resolve: resolveWork,
      reject: rejectWork,
    } = Promise.withResolvers<void>();
    this.pendingClears.set(docName, work);
    const finalize = () => {
      if (this.pendingClears.get(docName) === work) {
        this.pendingClears.delete(docName);
      }
    };
    void work.then(finalize, finalize);
    this.executeCloseAndClearPersistence(
      docName,
      replayPreserved,
      this.entries.get(docName),
      reason,
      replacedLineage,
    ).then(resolveWork, rejectWork);
    return work;
  }

  private async keepRestartEdits(
    docName: string,
    entry: ActivePoolEntry,
    whileShown: AbortSignal,
  ): Promise<void> {
    const current = Y.encodeStateAsUpdate(entry.provider.document);
    const buffered = this.bufferedUpdates.get(docName);
    if (
      this.hasPendingEdits(entry) &&
      !(
        buffered?.durable &&
        buffered.fullState?.length === current.length &&
        current.every((byte, index) => byte === buffered.fullState?.[index])
      )
    ) {
      let latest: Awaited<ReturnType<typeof captureRestartEdits>>;
      try {
        latest = await captureRestartEdits(
          this.recoveryScope(),
          docName,
          entry.persistenceBranch,
          entry.editorKind,
          entry.provider.document,
          entry.lastDiskAckedSV ?? entry.lastServerSyncedSV,
          MAX_BUFFER_BYTES,
        );
      } catch (error) {
        showRecoveryFailure(docName, whileShown, () => {
          const shown = this.entries.get(docName);
          if (shown?.kind !== 'active') return Promise.resolve();
          return this.keepRestartEdits(docName, shown, whileShown).then(
            () => {},
            () => {},
          );
        });
        throw error;
      }
      if (latest === null) this.bufferedUpdates.delete(docName);
      else this.bufferedUpdates.set(docName, latest);
    }
    clearRecoveryFailure(docName, whileShown);
  }

  private async preserveBeforeClear(
    docName: string,
    reason: RecoveredEditReason,
    replacedLineage: ReplacedLineage | undefined,
    clearedEntry: PoolEntry | undefined,
    whileShown = getBrainScopeSignal(),
  ): Promise<StoredCopyPreservation> {
    let preserved: StoredCopyPreservation;
    try {
      preserved = await this.preservePendingEdits(docName, reason, replacedLineage, clearedEntry);
    } catch (error) {
      showRecoveryFailure(docName, whileShown, () =>
        this.preserveBeforeClear(docName, reason, replacedLineage, clearedEntry, whileShown).then(
          () => {},
          () => {},
        ),
      );
      throw new RecoveryPreservationError(error);
    }
    if (preserved === 'preserved') clearRecoveryFailure(docName, whileShown);
    return preserved;
  }

  private closeKeepingUnreadableCopy(docName: string, entry: PoolEntry | undefined): void {
    if (entry === undefined) return;
    if (this.entries.get(docName) === entry) this.close(docName, false);
    else this.destroyEntry(entry, false);
  }

  private async executeCloseAndClearPersistence(
    docName: string,
    replayPreserved: boolean,
    entry: PoolEntry | undefined,
    reason: RecoveredEditReason,
    replacedLineage: ReplacedLineage | undefined,
  ): Promise<void> {
    if (
      !replayPreserved &&
      (await this.preserveBeforeClear(docName, reason, replacedLineage, entry)) ===
        'stored-copy-unreadable'
    ) {
      this.closeKeepingUnreadableCopy(docName, entry);
      return;
    }
    const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
    if (!replayPreserved) {
      await consumeReplayOutboxEntry({ ...this.recoveryScope(), branch, docName });
      this.bufferedUpdates.delete(docName);
      if (
        (await this.preserveBeforeClear(docName, reason, replacedLineage, entry)) ===
        'stored-copy-unreadable'
      ) {
        this.closeKeepingUnreadableCopy(docName, entry);
        return;
      }
      this.pendingDocumentSync?.forgetDocument(docName);
    }
    this.clearFailures.delete(docName);
    if (entry?.kind === 'active' && entry.persistence !== null) {
      const persistence = entry.persistence;
      try {
        if (this.entries.get(docName) === entry) this.close(docName, false);
        else this.destroyEntry(entry, false);
      } catch (err) {
        console.warn(`[ProviderPool] close before clearData threw for ${docName}:`, err);
      }
      try {
        await this.withClearDataTimeout(docName, persistence.clearData());
      } catch (err) {
        console.warn(`[ProviderPool] clearData on rename failed for ${docName}:`, err);
        this.clearFailures.add(docName);
        throw err;
      }
      return;
    }
    if (entry) {
      try {
        if (this.entries.get(docName) === entry) this.close(docName, false);
        else this.destroyEntry(entry, false);
      } catch (err) {
        console.warn(`[ProviderPool] close before IDB-by-name delete threw for ${docName}:`, err);
      }
    }

    const serverInstanceId = this.persistenceInstanceId();
    if (serverInstanceId === null) return;

    const dbName = clientPersistenceDbName({
      branch,
      serverInstanceId,
      docName,
      accountId: this.accountId,
      storageScope: this.storage?.scope,
    });
    if (dbName === undefined) return;
    try {
      await this.withClearDataTimeout(
        docName,
        new Promise<void>((resolve, reject) => {
          const req = deleteStoredDatabase(dbName);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => {
            console.warn(`[ProviderPool] IDB delete blocked for ${dbName}`);
          };
        }),
      );
    } catch (err) {
      console.warn(`[ProviderPool] IDB delete on rename failed for ${dbName}:`, err);
      this.clearFailures.add(docName);
      throw err;
    }
  }

  private discardBufferedUpdate(docName: string): void {
    const buffered = this.bufferedUpdates.get(docName);
    this.bufferedUpdates.delete(docName);
    if (buffered === undefined) return;
    this.emitUnsyncedWork();
    if (!buffered.durable) return;
    void consumeReplayOutboxEntry({
      branch: buffered.branch,
      docName,
      storageScope: this.storage?.scope,
    }).catch((err: unknown) => {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-outbox-discard-failed',
        ...this.recoveryTelemetryBase(docName),
        ...this.outboxFailureFields(err),
      });
    });
  }

  __test_seedBufferedUpdate(
    docName: string,
    update: Uint8Array,
    options: { fullState?: Uint8Array; durable?: boolean; branch?: string } = {},
  ): void {
    this.bufferedUpdates.set(docName, {
      delta: update,
      fullState: options.fullState ?? null,
      branch: options.branch ?? UNKNOWN_BRANCH_SENTINEL,
      durable: options.durable ?? false,
    });
  }
  __test_bufferedUpdatesSize(): number {
    return this.bufferedUpdates.size;
  }
  __test_hasBufferedUpdate(docName: string): boolean {
    return this.bufferedUpdates.has(docName);
  }
  __test_getBufferedUpdate(docName: string): Uint8Array | undefined {
    return this.bufferedUpdates.get(docName)?.delta;
  }

  setActive(docName: string): void {
    const entry = this.entries.get(docName);
    if (!entry) {
      throw new Error(`[ProviderPool] Cannot setActive — "${docName}" is not open`);
    }
    entry.lastAccessedAt = Date.now();
    this.touch(docName);
    this.activeDocName = docName;
    this.closeMovedPagesNoLongerShown();
    this.reconcileSubscriptions();
    this.notify();
  }

  clearActive(): void {
    if (this.activeDocName === null) return;
    this.activeDocName = null;
    this.reconcileSubscriptions();
    this.notify();
  }

  getActive(): PoolEntry | null {
    if (!this.activeDocName) return null;
    return this.entries.get(this.activeDocName) ?? null;
  }

  getActiveDocName(): string | null {
    return this.activeDocName;
  }

  has(docName: string): boolean {
    return this.entries.has(docName);
  }

  holdUntilCreated(docName: string): boolean {
    if (this._entries.has(docName) || this.pagesAwaitingCreate.has(docName)) return false;
    const holdId = randomUUID();
    this.pagesAwaitingCreate.set(docName, {
      holdId,
      create: 'sending',
      tabClosed: false,
      createKey: null,
      copies: newHeldPageCopies(`${HELD_PAGE_COPY_LOCK_PREFIX}${holdId}`),
    });
    this.emitUnsyncedWork();
    return true;
  }

  docNamesAwaitingCreate(): readonly string[] {
    return [...this.pagesAwaitingCreate.keys()];
  }

  heldNewPages(): HeldNewPages {
    return {
      awaiting: Array.from(this.pagesAwaitingCreate, ([docName, { holdId }]) => ({
        docName,
        holdId,
      })),
      created: [...this.pagesCreatedFromHold],
    };
  }

  noteCreateRefused(docName: string, recovery?: { committed: boolean }): 'kept' | 'abandoned' {
    const held = this.pagesAwaitingCreate.get(docName);
    if (held === undefined) return 'abandoned';
    if (recovery?.committed) held.copies.answered = true;
    if (held.tabClosed) {
      this.abandonAwaitingCreate(docName, 'refused-after-tab-closed');
      return 'abandoned';
    }
    if (held.copies.answered || recovery !== undefined) {
      const shown = this.isShownInEditor(docName);
      const wasActive = this.activeDocName === docName;
      this.abandonAwaitingCreate(docName, 'answered-create-refused');
      if (shown && this.open(docName) !== null && wasActive) this.setActive(docName);
      return 'abandoned';
    }
    held.create = 'refused';
    this.scheduleHeldPageCopy(held.copies);
    return 'kept';
  }

  noteCreateKey(docName: string, key: string): Promise<void> {
    const held = this.pagesAwaitingCreate.get(docName);
    if (held === undefined) return Promise.resolve();
    if (held.createKey?.key !== key)
      held.createKey = { key, firstSentAt: Date.now(), durable: false };
    const createKey = held.createKey;
    const entry = this._entries.get(docName);
    if (createKey.durable || entry?.kind !== 'active' || !this.hasPendingEdits(entry))
      return Promise.resolve();
    return this.keepHoldTextOrReport(held.copies, getBrainScopeSignal()).then((kept) => {
      if (kept) createKey.durable = true;
    });
  }

  beginCreateRetry(docName: string): boolean {
    const held = this.pagesAwaitingCreate.get(docName);
    if (held?.create !== 'refused') return false;
    held.create = 'sending';
    this.scheduleHeldPageCopy(held.copies);
    return true;
  }

  private abandonAwaitingCreate(
    docName: string,
    reason: 'refused-tab-closed' | 'refused-after-tab-closed' | 'answered-create-refused',
  ): void {
    const held = this.pagesAwaitingCreate.get(docName);
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-pool-held-page-abandoned',
      ...this.recoveryTelemetryBase(docName),
      reason,
    });
    this.pagesAwaitingCreate.delete(docName);
    notePageCreateSettled(docName);
    this.pendingDocumentSync?.forgetDocument(docName);
    const entry = this._entries.get(docName);
    if (entry !== undefined) {
      this.destroyEntry(
        entry,
        true,
        held === undefined ? undefined : { copies: held.copies, resume: undefined },
      );
      this._entries.delete(docName);
      this.lruOrder = this.lruOrder.filter((name) => name !== docName);
      if (this.activeDocName === docName) this.activeDocName = null;
    } else if (held !== undefined) {
      this.endHeldPageCopies(held.copies, held.copies.kept, getBrainScopeSignal());
    }
    this.emitUnsyncedWork();
    this.notify();
  }

  releaseCreated(docName: string, documentId?: string): void {
    const held = this.pagesAwaitingCreate.get(docName);
    if (held === undefined) return;
    this.pagesAwaitingCreate.delete(docName);
    this.pagesCreatedFromHold.push({ docName, holdId: held.holdId });
    held.copies.answered = true;
    const entry = this._entries.get(docName);
    let attached: Promise<void> | null = null;
    if (entry?.kind === 'active') {
      const { provider } = entry;
      if (documentId !== undefined) this.createdDocumentIds.set(provider.document, documentId);
      unmarkAwaitingCreate(provider);
      const writtenHere = new Set([
        ...clientsThatWrote(provider.document),
        provider.document.clientID,
      ]);
      const firstSync = ({ state }: { state: boolean }) => {
        if (!state) return;
        provider.off('synced', firstSync);
        if (this._entries.get(docName) === entry)
          dropServerBlankBesideHeldText(provider.document, writtenHere);
      };
      provider.on('synced', firstSync);
      this.managedProviders.get(provider)?.resume();
      this.session.attach(provider);
      const serverInstanceId = this.persistenceInstanceId();
      if (entry.persistence === null && serverInstanceId !== null && serverInstanceId.length > 0)
        attached = this.attachPersistenceOnceCleared(
          entry,
          serverInstanceId,
          this.pendingClears.get(docName),
        );
    }
    this.keepCopiesUntilSaved(docName, held.copies, entry, heldPageResume(held), attached);
    this.pendingDocumentSync?.wake();
    this.emitUnsyncedWork();
    this.notify();
  }

  moveAwaitingCreate(
    fromDocName: string,
    toDocName: string,
    retarget: (fromShown: boolean) => void,
  ): boolean {
    const held = this.pagesAwaitingCreate.get(fromDocName);
    if (
      held === undefined ||
      held.copies.answered ||
      fromDocName === toDocName ||
      this._entries.has(toDocName) ||
      this.pagesAwaitingCreate.has(toDocName)
    )
      return false;
    this.pagesAwaitingCreate.delete(fromDocName);
    this.pagesAwaitingCreate.set(toDocName, { ...held });
    const from = this._entries.get(fromDocName);
    if (from?.kind === 'active') {
      const moved = this.open(toDocName);
      if (moved?.kind === 'active') {
        const source = from.provider.document;
        const target = moved.provider.document;
        Y.applyUpdate(target, Y.encodeStateAsUpdate(source), HELD_PAGE_MOVE_ORIGIN);
        const forward = (update: Uint8Array) => {
          Y.applyUpdate(target, update, HELD_PAGE_MOVE_ORIGIN);
        };
        source.on('update', forward);
        this.pagesMovedAway.set(fromDocName, () => source.off('update', forward));
      }
    }
    const fromShown = this.isShownInEditor(fromDocName);
    retarget(fromShown);
    this.pendingDocumentSync?.remapDocument(fromDocName, toDocName);
    if (!fromShown) this.close(fromDocName, false);
    this.emitUnsyncedWork();
    this.notify();
    return true;
  }

  private keepHeldPageText(entry: ActivePoolEntry, copies: HeldPageCopies): Promise<void> {
    const write = copies.writing
      .catch(() => undefined)
      .then(() => this.writeHeldPageCopy(entry, copies));
    copies.writing = write;
    return write;
  }

  private async writeHeldPageCopy(entry: ActivePoolEntry, copies: HeldPageCopies): Promise<void> {
    if (copies.final !== null || !this.hasPendingEdits(entry)) return;
    const pageDoc = entry.provider.document;
    const whileShown = getBrainScopeSignal();
    await this.lockHeldPageCopies(copies);
    if (copies.final !== null) return;
    const written = await preserveDocument(
      this.recoveryScope(),
      entry.docName,
      entry.persistenceBranch,
      entry.editorKind,
      pageDoc,
      undefined,
      false,
      copies.answered ? 'created-page-not-saved' : 'page-not-created',
      undefined,
      undefined,
      { by: copies.lock, resume: this.heldPageCopiesResume(copies) },
    );
    if (copies.final !== null) {
      await this.dropHeldPageCopies(copies, written, copies.final);
      return;
    }
    const earlier = copies.kept;
    copies.kept = written;
    await this.dropHeldPageCopies(copies, earlier, written);
    clearRecoveryFailure(copies.lock, whileShown);
  }

  private keepHoldTextOrReport(copies: HeldPageCopies, whileShown: AbortSignal): Promise<boolean> {
    const holder = this.entryHolding(copies);
    if (holder === null) {
      clearRecoveryFailure(copies.lock, whileShown);
      return Promise.resolve(true);
    }
    return this.keepHeldPageText(holder, copies).then(
      () => true,
      (err: unknown) => {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-held-page-copy-failed',
          ...this.recoveryTelemetryBase(holder.docName),
          errorName: err instanceof Error ? err.name : 'non-error-throw',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        if (copies.final === null && copies.released === null)
          showRecoveryFailure(copies.lock, whileShown, async () => {
            await this.keepHoldTextOrReport(copies, whileShown);
          });
        return false;
      },
    );
  }

  private entryHolding(copies: HeldPageCopies): ActivePoolEntry | null {
    for (const [docName, held] of this.pagesAwaitingCreate) {
      if (held.copies !== copies) continue;
      const entry = this._entries.get(docName);
      return entry?.kind === 'active' ? entry : null;
    }
    for (const [docName, beingSaved] of this.copiesOfPagesBeingSaved) {
      if (beingSaved !== copies) continue;
      const entry = this._entries.get(docName);
      return entry?.kind === 'active' ? entry : null;
    }
    return null;
  }

  private heldPageCopiesResume(copies: HeldPageCopies): HeldPageResume | undefined {
    for (const held of this.pagesAwaitingCreate.values())
      if (held.copies === copies) return heldPageResume(held);
    return copies.released ?? undefined;
  }

  private heldPageCopiesShownAs(
    docName: string,
    provider: HocuspocusProvider,
  ): HeldPageCopies | null {
    const entry = this._entries.get(docName);
    if (entry?.kind !== 'active' || entry.provider !== provider) return null;
    return (
      this.pagesAwaitingCreate.get(docName)?.copies ??
      this.copiesOfPagesBeingSaved.get(docName) ??
      null
    );
  }

  private scheduleHeldPageCopy(copies: HeldPageCopies): void {
    if (copies.final !== null || copies.queued) return;
    copies.queued = true;
    const whileShown = getBrainScopeSignal();
    void copies.writing
      .catch(() => undefined)
      .then(() => {
        copies.queued = false;
        return this.keepHoldTextOrReport(copies, whileShown);
      });
  }

  private keepCopiesUntilSaved(
    docName: string,
    copies: HeldPageCopies,
    entry: PoolEntry | undefined,
    resume: HeldPageResume | undefined,
    attached: Promise<void> | null,
  ): void {
    if (entry?.kind !== 'active' || resume === undefined) {
      this.releaseHeldPageCopies(copies);
      return;
    }
    if (!this.hasPendingEdits(entry)) {
      this.endHeldPageCopies(copies, [], getBrainScopeSignal());
      return;
    }
    copies.released = resume;
    clearRecoveryFailure(copies.lock, getBrainScopeSignal());
    this.copiesOfPagesBeingSaved.set(docName, copies);
    this.scheduleHeldPageCopy(copies);
    if (attached === null) return;
    void this.whenKeptOnThisDevice(entry, attached).then((kept) => {
      if (kept) this.endCopiesOnceSaved(docName, true);
    });
  }

  private async whenKeptOnThisDevice(
    entry: ActivePoolEntry,
    attached: Promise<void>,
  ): Promise<boolean> {
    await attached;
    const persistence = entry.persistence;
    if (persistence === null) return false;
    const stored = await persistence.whenSynced
      .then(async (load) => {
        if (load !== 'loaded') return false;
        await persistence.flushFullState();
        return true;
      })
      .catch(() => false);
    return stored && entry.persistence === persistence;
  }

  private endCopiesOnceSaved(docName: string, keptOnThisDevice = false): void {
    const copies = this.copiesOfPagesBeingSaved.get(docName);
    const entry = this._entries.get(docName);
    if (copies === undefined || entry?.kind !== 'active') return;
    if (!keptOnThisDevice && (!entry.hasSynced || this.hasUncommittedEdits(entry))) return;
    this.copiesOfPagesBeingSaved.delete(docName);
    this.endHeldPageCopies(copies, [], getBrainScopeSignal());
  }

  private releaseHeldPageCopies(copies: HeldPageCopies): void {
    copies.final = copies.kept;
    void copies.writing
      .catch(() => undefined)
      .then(() => {
        copies.unlock?.();
        copies.unlock = null;
      });
  }

  resumeHeldPages(host: HeldPageResumeHost): () => void {
    const locks = globalThis.navigator?.locks;
    if (this.readOnlyDocument !== undefined || this.disposed || locks === undefined)
      return () => {};
    const scope = this.recoveryScope();
    const stop = new AbortController();
    const onDispose = () => stop.abort();
    this.disposeListeners.add(onDispose);
    void readRecoveredEdits(scope)
      .then((edits) => {
        if (stop.signal.aborted) return;
        for (const lock of resumableHeldPages(edits).keys())
          this.claimHeldPage(locks, lock, stop.signal, host);
      })
      .catch((error: unknown) =>
        console.warn('[Recovery] reading new pages to create again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
    return () => {
      stop.abort();
      this.disposeListeners.delete(onDispose);
    };
  }

  private claimHeldPage(
    locks: LockManager,
    lock: string,
    signal: AbortSignal,
    host: HeldPageResumeHost,
  ): void {
    void locks
      .request(lock, { signal }, async () => {
        if (this.disposed || signal.aborted) return undefined;
        const records = resumableHeldPages(await readRecoveredEdits(this.recoveryScope())).get(
          lock,
        );
        if (records === undefined || this.disposed || signal.aborted) return undefined;
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        const page = this.restoreHeldPage(lock, records, release, host);
        if (page === null) return undefined;
        host.resumed(page);
        return released;
      })
      .catch(async (error: unknown) => {
        if (signal.aborted) return;
        console.warn('[Recovery] creating a new page again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        const records = resumableHeldPages(await readRecoveredEdits(this.recoveryScope())).get(
          lock,
        );
        for (const edit of records ?? []) showRecoveredEdit(this.recoveryScope(), edit);
      })
      .catch((error: unknown) =>
        console.warn('[Recovery] offering a new page that was not created again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
  }

  private restoreHeldPage(
    lock: string,
    records: readonly ResumableHeldPageCopy[],
    release: () => void,
    host: HeldPageResumeHost,
  ): ResumedHeldPage | null {
    const latest = records.reduce((newest, edit) =>
      edit.savedAt > newest.savedAt ? edit : newest,
    );
    const copies = newHeldPageCopies(lock);
    copies.kept = records;
    copies.unlock = release;
    const restored = new Y.Doc();
    try {
      for (const edit of records) Y.applyUpdate(restored, edit.heldState);
      return this.restoreAwaitingCreate(
        latest.docName,
        copies,
        Y.encodeStateAsUpdate(restored),
        latest.resume,
        host,
      );
    } finally {
      restored.destroy();
    }
  }

  private restoreAwaitingCreate(
    recordedDocName: string,
    copies: HeldPageCopies,
    state: Uint8Array,
    resume: HeldPageResume,
    host: HeldPageResumeHost,
  ): ResumedHeldPage | null {
    const nameFree =
      !this.isAwaitingOrMovedPage(recordedDocName) &&
      !this.copiesOfPagesBeingSaved.has(recordedDocName);
    const createKey =
      nameFree && resume.idempotencyKey !== null && host.keyStillRemembered(resume.keyFirstSentAt)
        ? { key: resume.idempotencyKey, firstSentAt: resume.keyFirstSentAt, durable: true }
        : null;
    if ((resume.create === 'answered' || resume.idempotencyKey !== null) && createKey === null) {
      for (const edit of copies.kept) showRecoveredEdit(this.recoveryScope(), edit);
      return null;
    }
    copies.answered = resume.create === 'answered';
    const docName = nameFree ? storedDocumentPath(recordedDocName) : host.freeName(recordedDocName);
    const shown = this.isShownInEditor(docName);
    const wasActive = this.activeDocName === docName;
    this.close(docName);
    this.pagesAwaitingCreate.set(docName, {
      holdId: copies.lock.slice(HELD_PAGE_COPY_LOCK_PREFIX.length),
      create: 'sending',
      tabClosed: !shown,
      createKey,
      copies,
    });
    const entry = this.open(docName, !shown);
    if (entry?.kind !== 'active' || !this.pagesAwaitingCreate.has(docName)) {
      this.pagesAwaitingCreate.delete(docName);
      this.emitUnsyncedWork();
      return null;
    }
    if (wasActive) this.setActive(docName);
    Y.applyUpdate(entry.provider.document, state, HELD_PAGE_RESTORE_ORIGIN);
    this.emitUnsyncedWork();
    this.notify();
    return {
      docName,
      createKey:
        createKey === null
          ? { kind: 'new' }
          : {
              kind: resume.create === 'answered' ? 'answered' : 'resumed',
              idempotencyKey: createKey.key,
              firstSentAt: createKey.firstSentAt,
            },
    };
  }

  private lockHeldPageCopies(copies: HeldPageCopies): Promise<void> {
    const locks = globalThis.navigator?.locks;
    if (copies.unlock !== null || locks === undefined) return Promise.resolve();
    const { promise: granted, resolve } = Promise.withResolvers<void>();
    locks
      .request(copies.lock, () => {
        resolve();
        if (copies.final !== null) return undefined;
        return new Promise<void>((release) => {
          copies.unlock = release;
        });
      })
      .catch((error: unknown) => {
        console.warn('[Recovery] holding a new page copy for this window failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        resolve();
      });
    return granted;
  }

  private endHeldPageCopies(
    copies: HeldPageCopies,
    final: readonly RecoveredEdit[],
    whileShown: AbortSignal,
  ): void {
    copies.final = final;
    clearRecoveryFailure(copies.lock, whileShown);
    void copies.writing
      .catch(() => undefined)
      .then(async () => {
        const kept = copies.kept;
        copies.kept = [];
        let left = await this.dropHeldPageCopies(copies, kept, final);
        const leftAt = Date.now();
        for (const { copy, errorName } of left)
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-held-page-copy-left-behind',
            ...this.recoveryTelemetryBase(copy.docName),
            copyId: copy.id,
            errorName,
          });
        for (let retries = 0; left.length > 0; retries += 1) {
          const delay = Math.min(
            HELD_COPY_REMOVAL_RETRY_CEILING_MS,
            HELD_COPY_REMOVAL_RETRY_MS * 2 ** retries,
          );
          await new Promise((retry) => setTimeout(retry, delay));
          const tried = left;
          left = await this.dropHeldPageCopies(copies, [], final);
          for (const { copy } of tried)
            if (!left.some((still) => still.copy.id === copy.id))
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-pool-held-page-copy-left-behind-removed',
                ...this.recoveryTelemetryBase(copy.docName),
                copyId: copy.id,
                retries: retries + 1,
                waitedMs: Date.now() - leftAt,
              });
        }
        copies.unlock?.();
        copies.unlock = null;
      });
  }

  private async dropHeldPageCopies(
    copies: HeldPageCopies,
    list: readonly RecoveredEdit[],
    keep: readonly RecoveredEdit[],
  ): Promise<readonly UnremovedCopy[]> {
    const dropping = [...copies.stale.map(({ copy }) => copy), ...list].filter(
      (copy) => !keep.some((kept) => kept.id === copy.id),
    );
    copies.stale = [];
    await Promise.all(
      dropping.map((copy) =>
        removeRecoveredEdit(this.recoveryScope(), copy.id).catch((error: unknown) => {
          const errorName = error instanceof Error ? error.name : typeof error;
          copies.stale = [...copies.stale, { copy, errorName }];
          console.warn('[Recovery] dropping a superseded copy of a new page failed', {
            docName: copy.docName,
            copyId: copy.id,
            errorName,
          });
        }),
      ),
    );
    return copies.stale;
  }

  private isAwaitingOrMovedPage(docName: string): boolean {
    return this.pagesAwaitingCreate.has(docName) || this.pagesMovedAway.has(docName);
  }

  private entriesOutsideCreateHolds(): [string, PoolEntry][] {
    return Array.from(this.entries.entries()).filter(
      ([docName]) => !this.isAwaitingOrMovedPage(docName),
    );
  }

  private closeMovedPagesNoLongerShown(): void {
    for (const docName of this.pagesMovedAway.keys())
      if (!this.isShownInEditor(docName)) this.close(docName, false);
  }

  peek(docName: string): PoolEntry | null {
    return this.entries.get(docName) ?? null;
  }

  flushOnHide(): void {
    const whileShown = getBrainScopeSignal();
    for (const held of this.pagesAwaitingCreate.values())
      void this.keepHoldTextOrReport(held.copies, whileShown);
    if (this.mismatchInFlight !== null) return;
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (entry.provider.unsyncedChanges > 0) {
        if (entry.provider.isAttached) entry.provider.forceSync();
        void entry.persistence?.flushFullState().catch((err: unknown) => {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-flush-on-hide-failed',
            ...this.recoveryTelemetryBase(entry.docName),
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  resyncOnVisible(): void {
    this.resyncAll();
  }

  resyncAll(): void {
    if (this.mismatchInFlight !== null) return;
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (entry.syncState !== 'synced' || !entry.provider.isAttached) continue;
      entry.provider.forceSync();
    }
  }

  setOnPrincipalMismatch(callback: (() => void) | null): void {
    this.onPrincipalMismatch = callback;
  }

  setOnClientOutdated(callback: (() => void) | null): void {
    this.onClientOutdated = callback;
  }

  resumeAccountSession(): void {
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active' || !this.accountMismatchProviders.delete(entry.provider))
        continue;
      this.session.attach(entry.provider);
    }
  }

  private hasPendingDeviceSaveEdits(
    entry: ActivePoolEntry,
    doc = entry.provider.document,
  ): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      doc.store.pendingStructs !== null ||
      doc.store.pendingDs !== null ||
      hasUnacknowledgedDiskEdits(entry, doc)
    )
      return true;

    const { serverHeldClocks, lastDiskAckedSV } = entry;
    if (serverHeldClocks === undefined && entry.hasSynced) return this.hasPendingEdits(entry, doc);
    if (
      !entry.hasSynced &&
      (serverHeldClocks === undefined || entry.localLoadedSnapshot) &&
      this.hasLocalEditsBeforeFirstSync(entry, doc)
    )
      return true;

    return (
      hasUnsentDocumentContent(
        doc,
        serverHeldClocks ?? new Map(),
        entry.deletionReceipts?.roots ?? new Set(),
      ) ||
      (lastDiskAckedSV !== null &&
        Y.decodeUpdate(computeUnsyncedUpdate(doc, lastDiskAckedSV)).structs.length > 0)
    );
  }

  private pendingNavigationReplay(entry: ActivePoolEntry): DeviceReplayPending {
    const ready = () =>
      this._entries.get(entry.docName) === entry &&
      this.localEditsReachedServer(entry) &&
      !this.providersReplaying.has(entry.provider);
    let previouslyReady = ready();
    return new DeviceReplayPending((recheck) => {
      const check = () => {
        const nowReady = ready();
        const acknowledged = nowReady && !previouslyReady;
        previouslyReady = nowReady;
        if (acknowledged) recheck();
      };
      const stopWork = this.addUnsyncedWorkListener(check);
      const stopCommit = this.addCommitListener((name) => {
        if (name === entry.docName) check();
      });
      queueMicrotask(check);
      return () => {
        stopWork();
        stopCommit();
      };
    });
  }

  private assertNoLiveNavigationReplay(entry: ActivePoolEntry): void {
    if (
      this.replaysThatCanChangeDocument.has(entry.provider) ||
      this.bufferedUpdates.has(entry.docName) ||
      (entry.replayAwaitingReceipt && !this.serverCommittedDocumentContent(entry))
    ) {
      entry.retryReplayLookup?.();
      throw this.pendingNavigationReplay(entry);
    }
  }

  private async waitForLocalCopy(entry: ActivePoolEntry): Promise<void> {
    if (
      entry.persistence === null &&
      entry.hasSynced &&
      entry.persistenceAttachTask !== undefined &&
      this.hasPendingDeviceSaveEdits(entry)
    )
      await entry.persistenceAttachTask;
  }

  private async waitForReplayLookups(entries: readonly ActivePoolEntry[]): Promise<void> {
    const inFlight = () => entries.find((entry) => entry.replayLookup !== undefined)?.replayLookup;
    for (let lookup = inFlight(); lookup !== undefined; lookup = inFlight())
      await Promise.allSettled([lookup]);
  }

  private async checkDeviceNavigationReplay(
    entry: ActivePoolEntry,
    homeDeparture?: AbortSignal,
  ): Promise<'open' | 'closed'> {
    const doc = entry.provider.document;
    if (homeDeparture !== undefined) await this.waitForReplayLookups([entry]);
    this.assertNoLiveNavigationReplay(entry);
    const retryBeforeRead = entry.retryReplayLookup;
    const row = await readReplayOutboxEntry({
      branch: UNKNOWN_BRANCH_SENTINEL,
      docName: entry.docName,
      storageScope: this.storage?.scope,
    });
    if (homeDeparture !== undefined) await this.waitForReplayLookups([entry]);
    homeDeparture?.throwIfAborted();
    const current = this._entries.get(entry.docName);
    if (this.mismatchInFlight !== null) throw new Error('Page changed during navigation save');
    if (
      homeDeparture !== undefined &&
      current === undefined &&
      !this.disposed &&
      row === null &&
      !this.hasPendingDeviceSaveEdits(entry, doc)
    ) {
      this.assertNoLiveNavigationReplay(entry);
      return 'closed';
    }
    if (current !== entry || entry.kind !== 'active')
      throw new Error('Page changed during navigation save');
    if (
      row !== null ||
      (homeDeparture !== undefined &&
        entry.retryReplayLookup !== undefined &&
        entry.retryReplayLookup !== retryBeforeRead)
    ) {
      entry.retryReplayLookup?.();
      throw this.pendingNavigationReplay(entry);
    }
    if (entry.retryReplayLookup !== undefined) {
      delete entry.retryReplayLookup;
      this.runHeldWritesIfLocalEditsReachedServer(entry);
    }
    this.assertNoLiveNavigationReplay(entry);
    return 'open';
  }

  async prepareForNavigation(homeDeparture?: AbortSignal): Promise<void> {
    if (this.mismatchInFlight !== null) await this.mismatchInFlight;
    const scope = this.storage?.scope;
    const device = scope?.per === 'brain' && scope.brain?.host === 'device';
    homeDeparture?.throwIfAborted();
    const checkedDeviceEntries = new Map<ActivePoolEntry, HeldPageCopies | undefined>();
    const leftWithoutLocalSave = new Set<ActivePoolEntry>();
    const saves = Array.from(this._entries.values(), async (entry) => {
      if (entry.kind !== 'active' || this.pagesMovedAway.has(entry.docName)) return;
      if (device) {
        const replay = this.checkDeviceNavigationReplay(entry, homeDeparture);
        const held = this.pagesAwaitingCreate.get(entry.docName);
        checkedDeviceEntries.set(entry, held?.copies);
        if (homeDeparture === undefined && held !== undefined) {
          await Promise.all([this.keepHeldPageText(entry, held.copies), replay]);
          return;
        }
        if ((await replay) === 'closed') return;
      }
      const held = this.pagesAwaitingCreate.get(entry.docName);
      if (held !== undefined) {
        await this.keepHeldPageText(entry, held.copies);
        return;
      }
      if (device && homeDeparture !== undefined) await this.waitForLocalCopy(entry);
      const persistence = entry.persistence;
      const pageDoc = entry.provider.document;
      if (persistence === null) {
        if (this.hasPendingDeviceSaveEdits(entry)) {
          throw new Error('Pending edits do not have local persistence');
        }
        if (!device) leftWithoutLocalSave.add(entry);
        return;
      }
      if (
        (await localCopyLoadFailed(persistence)) &&
        !this.hasPendingDeviceSaveEdits(entry, pageDoc)
      ) {
        leftWithoutLocalSave.add(entry);
        return;
      }
      try {
        await persistence.flushFullState();
      } catch (error) {
        if (
          error instanceof ClientPersistenceClosedByBrowserError &&
          this.serverHoldsDocumentContent(entry, pageDoc) &&
          !this.hasPendingDeviceSaveEdits(entry, pageDoc)
        ) {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-navigation-local-save-skipped',
            ...this.recoveryTelemetryBase(entry.docName),
            proof: entry.serverHeldClocks === undefined ? 'acknowledged' : 'received',
            errorName: error.name,
            errorMessage: error.message,
          });
          leftWithoutLocalSave.add(entry);
          return;
        }
        if (!(error instanceof ClientPersistenceLineageMismatchError)) throw error;
        this.reportCopyOfOtherLineage(entry.docName, 'navigation', error);
        if (this.hasPendingEdits(entry, pageDoc))
          await preserveDocument(
            this.recoveryScope(),
            entry.docName,
            entry.persistenceBranch,
            entry.editorKind,
            pageDoc,
            undefined,
            true,
            'document-changed',
          );
      }
    });
    const markLeftWithoutLocalSave = () => {
      for (const entry of leftWithoutLocalSave) this.departuresWithoutLocalSave.add(entry);
    };
    if (!device) {
      await Promise.all(saves);
      markLeftWithoutLocalSave();
      return;
    }
    let replay: DeviceReplayPending | undefined;
    await Promise.all(
      saves.map((save) =>
        save.catch((error: unknown) => {
          if (!(error instanceof DeviceReplayPending)) throw error;
          replay ??= error;
        }),
      ),
    );
    if (replay !== undefined) throw replay;
    if (homeDeparture !== undefined)
      await this.waitForReplayLookups([...checkedDeviceEntries.keys()]);
    const check = () => {
      homeDeparture?.throwIfAborted();
      if (this.disposed || this.mismatchInFlight !== null)
        throw new Error('Page changed during navigation save');
      for (const entry of this._entries.values()) {
        if (entry.kind !== 'active' || this.pagesMovedAway.has(entry.docName)) continue;
        if (!checkedDeviceEntries.has(entry))
          throw new Error('Page changed during navigation save');
        this.assertNoLiveNavigationReplay(entry);
        if (homeDeparture !== undefined && entry.retryReplayLookup !== undefined) {
          entry.retryReplayLookup();
          throw this.pendingNavigationReplay(entry);
        }
        const hold = checkedDeviceEntries.get(entry);
        if (!this.hasPendingDeviceSaveEdits(entry)) continue;
        if (hold !== undefined && !this.pagesAwaitingCreate.has(entry.docName)) {
          if (
            homeDeparture !== undefined ||
            this.copiesOfPagesBeingSaved.get(entry.docName) !== hold
          )
            throw new Error('Page changed during navigation save');
          const current = Y.encodeStateAsUpdate(entry.provider.document);
          if (
            !hold.kept.some(
              (copy) => copy.heldState !== undefined && equalFlat(copy.heldState, current),
            )
          )
            throw new Error('Page changed during navigation save');
        } else if (entry.persistence === null && !this.pagesAwaitingCreate.has(entry.docName))
          throw new Error('Pending edits do not have local persistence');
      }
    };
    check();
    if (homeDeparture === undefined) markLeftWithoutLocalSave();
    else {
      checkBeforeDeviceHome(
        homeDeparture,
        () => this.waitForReplayLookups([...checkedDeviceEntries.keys()]),
        () => {
          check();
          markLeftWithoutLocalSave();
          this.homeDepartures.add(homeDeparture);
          homeDeparture.addEventListener('abort', () => this.homeDepartures.delete(homeDeparture), {
            once: true,
          });
        },
      );
    }
  }

  async keepRefusedEdits(): Promise<void> {
    if (this.mismatchInFlight !== null) await this.mismatchInFlight;
    const unsent = Array.from(this._entries.values()).filter(
      (entry): entry is ActivePoolEntry =>
        entry.kind === 'active' &&
        !this.pagesMovedAway.has(entry.docName) &&
        this.hasPendingEdits(entry),
    );
    const refused = unsent.filter((entry) => !this.pagesAwaitingCreate.has(entry.docName));
    const refusedNames = new Set(unsent.map((entry) => entry.docName));
    await Promise.all([
      ...unsent.flatMap((entry) => {
        const held = this.pagesAwaitingCreate.get(entry.docName);
        return held === undefined ? [] : [this.keepHeldPageText(entry, held.copies)];
      }),
      ...refused.map((entry) => this.closeAndClearPersistence(entry.docName, true, 'edit-refused')),
      ...Array.from(this.clearFailures)
        .filter((docName) => !refusedNames.has(docName) && !this._entries.has(docName))
        .map((docName) => this.runCloseAndClearPersistence(docName, true, 'edit-refused')),
    ]);
  }

  private reportCopyOfOtherLineage(
    docName: string,
    via: 'navigation' | 'teardown' | 'backfill',
    error: ClientPersistenceLineageMismatchError,
  ): void {
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-doc-lineage-mismatch',
      ...this.recoveryTelemetryBase(docName),
      via,
      staleEpoch: error.storedEpoch,
      liveEpoch: error.liveEpoch,
    });
  }

  hasAnyUnsyncedWork(): boolean {
    if (this.pendingDocumentSync?.hasWaitingDocuments()) return true;
    return this.docNamesAwaitingAcknowledgement().length > 0;
  }

  private docNamesAwaitingAcknowledgement(): string[] {
    const docNames: string[] = [];
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active' || entry.provider.unsyncedChanges === 0) continue;
      if (this.pendingDocumentSync !== null && !entry.provider.isAttached) continue;
      docNames.push(entry.docName);
    }
    for (const docName of this.pagesAwaitingCreate.keys())
      if (!docNames.includes(docName)) docNames.push(docName);
    return docNames;
  }

  unsavedWorkReport(): UnsavedWorkReport {
    const sources: UnsavedWorkSourceKind[] = [];
    const docNames = new Set<string>();
    const awaiting = this.docNamesAwaitingAcknowledgement();
    if (awaiting.length > 0) sources.push('unacknowledged');
    for (const docName of awaiting) docNames.add(docName);
    const unreadable = this.pendingDocumentSync?.unreadableDocNames() ?? [];
    const pending = (this.pendingDocumentSync?.waitingDocNames() ?? []).filter(
      (docName) => !unreadable.includes(docName),
    );
    if (pending.length > 0) sources.push('pending-sync');
    for (const docName of pending) docNames.add(docName);
    if (unreadable.length > 0) sources.push('unreadable-record');
    for (const docName of unreadable) docNames.add(docName);
    const buffered = [...this.bufferedUpdates]
      .filter(([, update]) => !update.durable)
      .map(([docName]) => docName);
    if (buffered.length > 0) sources.push('buffered-replay');
    for (const docName of buffered) docNames.add(docName);
    if (this.providersReplaying.size > 0) sources.push('replay-in-flight');
    return { sources, docNames: [...docNames].sort() };
  }

  resyncUnsavedWork(): void {
    if (this.mismatchInFlight !== null) return;
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active' || entry.provider.unsyncedChanges === 0) continue;
      if (entry.provider.isAttached) entry.provider.forceSync();
    }
    this.pendingDocumentSync?.wake();
  }

  docNamesWithPendingEdits(): string[] {
    const names = new Set(this.pendingDocumentSync?.pendingDocNames() ?? []);
    if (this.pendingDocumentSync === null) {
      for (const entry of this._entries.values()) {
        if (
          entry.kind === 'active' &&
          !this.pagesMovedAway.has(entry.docName) &&
          this.hasPendingEdits(entry)
        )
          names.add(entry.docName);
      }
    }
    for (const [docName, buffered] of this.bufferedUpdates) {
      if (!buffered.durable) names.add(docName);
    }
    return [...names].sort();
  }

  private activeEntryOf(provider: HocuspocusProvider): ActivePoolEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.kind === 'active' && entry.provider === provider) return entry;
    }
    return undefined;
  }

  private localEditsReachedServer(entry: ActivePoolEntry): boolean {
    return (
      entry.retryReplayLookup === undefined &&
      !this.replaysThatCanChangeDocument.has(entry.provider) &&
      this.serverCommittedDocumentContent(entry)
    );
  }

  localEditsAwaitServer(provider: HocuspocusProvider): boolean {
    const entry = this.activeEntryOf(provider);
    return entry !== undefined && provider.synced && !this.localEditsReachedServer(entry);
  }

  holdWriteUntilServerHoldsLocalEdits(
    provider: HocuspocusProvider,
    owner: object,
    handlers: HeldWriteHandlers,
  ): void {
    const entry = this.activeEntryOf(provider);
    if (entry === undefined) return;
    const earlier = this.writesAwaitingServer.get(provider)?.get(owner);
    if (earlier === undefined)
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-held-write',
        docName: entry.docName,
        outcome: 'held',
      });
    this.keepHeldWrite(provider, owner, { handlers, heldAt: earlier?.heldAt ?? Date.now() });
    if (this.localEditsReachedServer(entry))
      this.endHeldWrite(provider, owner, { outcome: 'dispatched' });
  }

  releaseHeldWrite(provider: HocuspocusProvider, owner: object): void {
    this.endHeldWrite(provider, owner, { outcome: 'released' });
  }

  private keepHeldWrite(provider: HocuspocusProvider, owner: object, held: HeldWrite): void {
    const writes = this.writesAwaitingServer.get(provider) ?? new Map<object, HeldWrite>();
    writes.set(owner, held);
    this.writesAwaitingServer.set(provider, writes);
  }

  private endHeldWrites(provider: HocuspocusProvider, end: HeldWriteEnd): void {
    for (const owner of Array.from(this.writesAwaitingServer.get(provider)?.keys() ?? []))
      this.endHeldWrite(provider, owner, end);
  }

  private endHeldWrite(provider: HocuspocusProvider, owner: object, end: HeldWriteEnd): void {
    const writes = this.writesAwaitingServer.get(provider);
    const ended = writes?.get(owner);
    if (writes === undefined || ended === undefined) return;
    writes.delete(owner);
    if (writes.size === 0) this.writesAwaitingServer.delete(provider);
    switch (end.outcome) {
      case 'dispatched':
        if (this.attemptHeldWrite(provider, ended) === 'still-held') {
          this.keepHeldWrite(provider, owner, ended);
          return;
        }
        break;
      case 'page-closed':
        ended.handlers.pageClosed();
        break;
      case 'page-recycled':
        if (!this.writesAwaitingServer.get(end.replacement)?.has(owner))
          this.keepHeldWrite(end.replacement, owner, ended);
        break;
      case 'released':
        break;
      default:
        assertNeverHeldWriteEnd(end);
    }
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-held-write',
      docName: provider.configuration.name ?? '',
      outcome: end.outcome,
      waitedMs: Date.now() - ended.heldAt,
    });
  }

  private attemptHeldWrite(provider: HocuspocusProvider, held: HeldWrite): HeldWriteAttempt {
    try {
      return held.handlers.write(provider);
    } catch (err) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-pool-held-write-threw',
        docName: provider.configuration.name ?? '',
        error: err instanceof Error ? err.message : String(err),
      });
      return 'taken';
    }
  }

  private runHeldWritesIfLocalEditsReachedServer(entry: ActivePoolEntry): void {
    if (entry.replayAwaitingReceipt && this.serverCommittedDocumentContent(entry))
      delete entry.replayAwaitingReceipt;
    if (this.writesAwaitingServer.has(entry.provider) && this.localEditsReachedServer(entry))
      this.endHeldWrites(entry.provider, { outcome: 'dispatched' });
  }

  docNamesUncommitted(): string[] {
    const names = new Set([
      ...(this.pendingDocumentSync?.waitingDocNames() ?? []),
      ...this.docNamesUncommittedHere(),
    ]);
    for (const docName of this.pagesAwaitingCreate.keys()) names.delete(docName);
    for (const docName of this.pagesMovedAway.keys()) names.delete(docName);
    return [...names].sort();
  }

  docNamesOnlyUnreadable(): string[] {
    const uncommittedHere = new Set(this.docNamesUncommittedHere());
    return (this.pendingDocumentSync?.unreadableDocNames() ?? [])
      .filter((docName) => !uncommittedHere.has(docName))
      .sort();
  }

  private docNamesUncommittedHere(): string[] {
    const names: string[] = [];
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (this.pendingDocumentSync !== null && !entry.provider.isAttached) continue;
      if (this.hasUncommittedEdits(entry)) names.push(entry.docName);
    }
    names.push(...this.bufferedUpdates.keys());
    return names;
  }

  uncommittedDiagnostics(docNames: readonly string[]): UncommittedDocDiagnostic[] {
    return docNames.map((docName) => {
      const entry = this._entries.get(docName);
      const active = entry?.kind === 'active' ? entry : undefined;
      return {
        docName,
        pending: this.pendingDocumentSync?.diagnostic(docName) ?? null,
        open: active !== undefined,
        attached: active?.provider.isAttached ?? false,
        unsyncedChanges: active?.provider.unsyncedChanges ?? 0,
        uncommittedEdits: active !== undefined && this.hasUncommittedEdits(active),
        buffered: this.bufferedUpdates.has(docName),
      };
    });
  }

  docNamesToOpenForSaving(): string[] {
    return this.docNamesWithPendingEdits().filter((docName) => !this.isShownInEditor(docName));
  }

  hasUnsavedWork(): boolean {
    return this.hasAnyUnsyncedWork() || this.hasPendingReplay();
  }

  hasPendingReplay(): boolean {
    if (this.providersReplaying.size > 0) return true;
    for (const buffered of this.bufferedUpdates.values()) {
      if (!buffered.durable) return true;
    }
    return false;
  }

  openDocNames(): string[] {
    const docNames: string[] = [];
    for (const [docName, entry] of this._entries) {
      if (entry.kind === 'active') docNames.push(docName);
    }
    return docNames;
  }

  docNamesToOpenForReplay(): string[] {
    const docNames: string[] = [];
    for (const [docName, buffered] of this.bufferedUpdates) {
      if (!buffered.durable && !this.entries.has(docName)) docNames.push(docName);
    }
    return docNames;
  }

  addUnsyncedWorkListener(cb: () => void): () => void {
    this.unsyncedWorkListeners.add(cb);
    return () => {
      this.unsyncedWorkListeners.delete(cb);
    };
  }

  addCommitListener(cb: (docName: string) => void): () => void {
    this.commitListeners.add(cb);
    return () => {
      this.commitListeners.delete(cb);
    };
  }

  private emitCommitted(docName: string): void {
    for (const cb of this.commitListeners) {
      try {
        cb(docName);
      } catch (err) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-commit-listener-threw',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private emitUnsyncedWork(): void {
    for (const cb of this.unsyncedWorkListeners) {
      try {
        cb();
      } catch (err) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-unsynced-work-listener-threw',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  addDisposeListener(cb: () => void): void {
    this.disposeListeners.add(cb);
  }

  recycle(docName: string): void {
    this.recycleDisconnectedEntry(docName);
  }

  dispose(): void {
    this.disposed = true;
    for (const cb of this.disposeListeners) cb();
    this.disposeListeners.clear();
    this.restartRecoveryStartListeners.clear();
    this.stopWatchingDrafts();
    this.unregisterRecoveryBrain();
    this.unsubscribePageList();
    this.lineageChangeGenerations.clear();
    for (const docName of this.pagesAwaitingCreate.keys()) notePageCreateSettled(docName);
    const beingSaved = new Map(this.copiesOfPagesBeingSaved);
    this.copiesOfPagesBeingSaved.clear();
    const holds = new Map(this.pagesAwaitingCreate);
    this.pagesAwaitingCreate.clear();
    const movedAway = new Set(this.pagesMovedAway.keys());
    for (const stopForwarding of this.pagesMovedAway.values()) stopForwarding();
    this.pagesMovedAway.clear();
    this.pendingDocumentSync?.dispose();
    this.unregisterPendingSyncLifecycle?.();
    const leftForHome = [...this.homeDepartures].some((departure) =>
      hasReachedDeviceHome(departure),
    );
    for (const entry of this._entries.values()) {
      const held = holds.get(entry.docName);
      const saving = beingSaved.get(entry.docName);
      this.destroyEntry(
        entry,
        !movedAway.has(entry.docName),
        held !== undefined
          ? { copies: held.copies, resume: heldPageResume(held) }
          : saving !== undefined
            ? { copies: saving, resume: undefined }
            : undefined,
        leftForHome,
      );
    }
    for (const [docName, held] of holds)
      if (!this._entries.has(docName))
        this.endHeldPageCopies(held.copies, held.copies.kept, getBrainScopeSignal());
    for (const [docName, copies] of beingSaved)
      if (!this._entries.has(docName)) this.releaseHeldPageCopies(copies);
    this._entries.clear();
    this.pagesCreatedFromHold.length = 0;
    this.lruOrder = [];
    this.activeDocName = null;
    this.visibleDocNames.clear();
    this.onChange = null;
    this.bufferedUpdates.clear();
    this.pendingClears.clear();
    this.clearFailures.clear();
    this.handledStaleClaims.clear();
    this.docLineages.clear();
    this.onPrincipalMismatch = null;
    this.onClientOutdated = null;
    this.accountMismatchProviders.clear();
    this.outdatedClientProviders.clear();
    this.mismatchInFlight = null;
    this.onRenameRedirect = null;
    this.onDocDeleted = null;
    this.evictListeners.clear();
    this.serverRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
    this.cachedServerInstanceId = null;
    this.pendingServerInstanceKnown = null;
    this.tabIdentity = null;
    this.recoveryMismatchStaleClaim = undefined;
    this.unsyncedWorkListeners.clear();
    this.commitListeners.clear();
    this.onDraftChange = null;
  }

  private evictLru(): boolean {
    for (const docName of this.lruOrder) {
      const entry = this._entries.get(docName);
      if (
        entry?.kind === 'active' &&
        (this.pagesAwaitingCreate.has(docName) ||
          (entry.persistence === null && this.hasPendingEdits(entry)) ||
          (this.pendingDocumentSync !== null &&
            ((entry.localLoadedSnapshot && !entry.hasSynced
              ? this.hasPendingEdits(entry)
              : entry.provider.unsyncedChanges > 0) ||
              this.pendingDocumentSync.isDraining(docName))))
      )
        continue;
      if (!this.isProtected(docName)) {
        mark('ok/pool/evict-lru', { docName });
        this.close(docName);
        return true;
      }
    }
    return false;
  }

  private destroyEntry(
    entry: PoolEntry,
    preserve = true,
    held:
      | { readonly copies: HeldPageCopies; readonly resume: HeldPageResume | undefined }
      | undefined = undefined,
    leftForHome = false,
  ): void {
    const heldCopies = held?.copies;
    if (entry.kind === 'tearing-down') return;

    this.endHeldWrites(entry.provider, { outcome: 'page-closed' });

    this.accountMismatchProviders.delete(entry.provider);
    this.outdatedClientProviders.delete(entry.provider);
    this.managedProviders.delete(entry.provider);
    const observerCleanup = entry.observerCleanup;
    const observerFireCounterCleanup = entry.observerFireCounterCleanup;
    const persistence = entry.persistence;
    const serverHeld =
      this.serverHoldsDocumentContent(entry) && globalThis.crypto?.subtle !== undefined;
    const serverCopy =
      preserve &&
      persistence !== null &&
      entry.hasSynced &&
      (entry.serverCopyStored !== true || serverHeld)
        ? {
            persistence,
            update: Y.encodeStateAsUpdate(entry.provider.document),
            serverContentHash: serverHeld
              ? documentContentHash(entry.provider.document)
              : entry.serverContentHash,
          }
        : null;
    const pendingRecycleTimer = entry.pendingRecycleTimer;
    const docName = entry.docName;
    const whileShown = getBrainScopeSignal();
    clearDocRefusedForStorage(docName);
    dismissDocumentSaveNotice(docName);

    delete entry.serverDrivenCloseBackoffStartedAt;
    const torn = entry as unknown as TearingDownPoolEntry;
    torn.kind = 'tearing-down';
    torn.persistence = null;
    torn.observerCleanup = null;
    torn.observerFireCounterCleanup = null;
    torn.pendingRecycleTimer = null;
    torn.serverDrivenCloseReauthInFlight = false;
    torn.serverDrivenCloseReauthAttempts = 0;

    if (pendingRecycleTimer) clearTimeout(pendingRecycleTimer);

    retireSyncPromise(docName, entry.provider);
    forgetLocalCopy(docName, entry.provider);
    this.fireEvict(docName);
    try {
      observerCleanup?.();
    } catch (err) {
      console.warn(`[ProviderPool] observer cleanup threw for ${docName}:`, err);
    }
    try {
      observerFireCounterCleanup?.();
    } catch (err) {
      console.warn(`[ProviderPool] observer-fire-counter cleanup threw for ${docName}:`, err);
    }
    clearObserverFireCounter(docName);

    const finish = () => {
      if (persistence !== null) {
        void persistence
          .destroy()
          .catch((err: unknown) =>
            console.warn(`[ProviderPool] persistence destroy failed for ${docName}:`, err),
          );
      }
      try {
        destroyCollaborationProvider(torn.provider);
      } catch (err) {
        console.warn(`[ProviderPool] Provider destroy failed for ${docName}:`, err);
      }
    };
    const branch = entry.persistenceBranch;
    const editorKind = entry.editorKind;
    const pageDoc = entry.provider.document;
    const keepAsRecoveredEdit = (reason?: RecoveredEditReason) =>
      preserveDocument(
        this.recoveryScope(),
        docName,
        branch,
        editorKind,
        pageDoc,
        undefined,
        held?.resume === undefined,
        reason,
        undefined,
        undefined,
        held?.resume === undefined ? undefined : { by: held.copies.lock, resume: held.resume },
      );
    const leftWithoutLocalSave = held === undefined && this.departuresWithoutLocalSave.has(entry);
    const keepsEdits =
      preserve &&
      (leftWithoutLocalSave ||
      (leftForHome && persistence === null && held === undefined && entry.hasSynced)
        ? this.hasPendingDeviceSaveEdits(entry)
        : this.hasPendingEdits(entry));
    const keepInLocalCopy = (local: ClientPersistenceProvider): Promise<readonly RecoveredEdit[]> =>
      local.flushFullState().then(
        () => [],
        (error: unknown) => {
          if (!(error instanceof ClientPersistenceLineageMismatchError)) throw error;
          this.reportCopyOfOtherLineage(docName, 'teardown', error);
          return keepAsRecoveredEdit('document-changed');
        },
      );
    const keepAsRecoveredEditOrRefuse = (): Promise<readonly RecoveredEdit[]> =>
      keepAsRecoveredEdit().then((kept) => {
        if (kept.length === 0 && this.hasPendingDeviceSaveEdits(entry))
          throw new Error(
            'Pending edits were kept neither in the local copy nor as a recovered edit',
          );
        return kept;
      });
    const keepBeforeClosing = (): Promise<readonly RecoveredEdit[]> =>
      leftWithoutLocalSave
        ? persistence === null
          ? keepAsRecoveredEditOrRefuse()
          : keepInLocalCopy(persistence).catch(keepAsRecoveredEditOrRefuse)
        : persistence === null
          ? keepAsRecoveredEdit(
              heldCopies === undefined
                ? undefined
                : heldCopies.answered
                  ? 'created-page-not-saved'
                  : 'page-not-created',
            )
          : keepInLocalCopy(persistence);
    let keeping = false;
    const keep = (): Promise<void> => {
      if (keeping) return Promise.resolve();
      keeping = true;
      return keepBeforeClosing().then(
        (kept) => {
          keeping = false;
          finish();
          clearRecoveryFailure(docName, whileShown);
          clearRecoveryFailure(pageDoc, whileShown);
          if (heldCopies !== undefined) this.endHeldPageCopies(heldCopies, kept, whileShown);
        },
        (error: unknown) => {
          keeping = false;
          console.warn('[Recovery] teardown refused', error);
          showRecoveryFailure(pageDoc, whileShown, keep);
        },
      );
    };
    if (keepsEdits) noteEditsBeingKept(keep(), whileShown);
    if (serverCopy !== null) {
      void serverCopy.persistence
        .storeUpdate(serverCopy.update, serverCopy.serverContentHash)
        .catch((err: unknown) => {
          if (err instanceof ClientPersistenceLineageMismatchError) {
            this.reportCopyOfOtherLineage(docName, 'teardown', err);
            return;
          }
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-client-persistence-attach-failed',
            ...this.recoveryTelemetryBase(docName),
            phase: 'backfill',
            via: 'teardown',
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
    }
    if (keepsEdits) return;
    if (heldCopies !== undefined) this.endHeldPageCopies(heldCopies, [], whileShown);
    finish();
    if (preserve) clearRecoveryFailure(docName, whileShown);
  }

  private recycleDisconnectedEntry(docName: string, preserve = true): void {
    const entry = this.entries.get(docName);
    if (entry?.kind !== 'active') return;
    if (
      preserve &&
      entry.persistence === null &&
      this.hasPendingEdits(entry) &&
      (entry.hasSynced || hasMaterializedLocalContent(entry.provider.document)) &&
      !this.bufferedUpdates.has(docName)
    )
      return;

    const wasActive = this.activeDocName === docName;
    mark('ok/pool/recycle-disconnected', { docName, wasActive });
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-recycle-entry',
      docName,
      wasActive,
    });

    const heldForReplacement = wasActive
      ? this.writesAwaitingServer.get(entry.provider)
      : undefined;
    if (heldForReplacement !== undefined) this.writesAwaitingServer.delete(entry.provider);
    this.destroyEntry(entry, preserve);
    this._entries.delete(docName);
    this.lruOrder = this.lruOrder.filter((n) => n !== docName);

    if (wasActive) {
      const reopened = this.open(docName);
      if (reopened) this.setActive(docName);
      if (heldForReplacement !== undefined) {
        this.writesAwaitingServer.set(entry.provider, heldForReplacement);
        this.endHeldWrites(
          entry.provider,
          reopened?.kind === 'active'
            ? { outcome: 'page-recycled', replacement: reopened.provider }
            : { outcome: 'page-closed' },
        );
      }
      return;
    }

    this.notify();
  }
}
