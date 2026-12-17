import type {
  FolderSyncGuardResource,
  FolderSyncOperationKind,
  FolderSyncOperationRefusalReason,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainActionAuthority } from '../brain-action-authority.ts';

export interface FolderSyncBindingRecord {
  readonly bindingId: string;
  readonly clientBindingId: string;
  readonly incarnationId: string;
  readonly protocol: 1;
  readonly status: 'active' | 'revoked';
}

interface FolderSyncOperationIdentity {
  readonly operationId: string;
  readonly kind: FolderSyncOperationKind;
  readonly operationHash: string;
}

export type FolderSyncOperationRecord =
  | (FolderSyncOperationIdentity & { readonly state: 'pending'; readonly cleanup: 'none' })
  | (FolderSyncOperationIdentity & {
      readonly state: 'applied';
      readonly receipt: FolderSyncReceipt;
      readonly cleanup: 'pending' | 'complete';
    })
  | (FolderSyncOperationIdentity & {
      readonly state: 'refused';
      readonly reason: FolderSyncOperationRefusalReason;
      readonly cleanup: 'none';
    });

interface FolderSyncBatchIdentity {
  readonly batchId: string;
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly sequence: number;
  readonly manifestHash: string;
}

export type FolderSyncBatchRecord =
  | (FolderSyncBatchIdentity & {
      readonly compacted: false;
      readonly reviewId: string;
      readonly status: 'staging';
      readonly operationCount: number;
      readonly pagesReceived: number;
      readonly operationsReceived: number;
    })
  | (FolderSyncBatchIdentity & {
      readonly compacted: false;
      readonly reviewId: string;
      readonly status: 'open' | 'sealed' | 'completed';
      readonly executionGeneration: number;
      readonly summaryDigest?: string;
      readonly operations: readonly FolderSyncOperationRecord[];
    })
  | (FolderSyncBatchIdentity & {
      readonly compacted: true;
      readonly summaryDigest: string;
      readonly closedSequence: number;
    });

export interface FolderSyncRegisteredOperation {
  readonly operationId: string;
  readonly kind: FolderSyncOperationKind;
  readonly operationHash: string;
  readonly descriptor: string;
  readonly dependencies: readonly string[];
  readonly produced: readonly string[];
}

interface FolderSyncCaller {
  readonly principalId: string;
  readonly authority?: BrainActionAuthority;
}

export interface FolderSyncBindingRegistration extends FolderSyncCaller {
  readonly clientBindingId: string;
  readonly protocol: 1;
}

export interface FolderSyncBindingReplacement extends FolderSyncCaller {
  readonly bindingId: string;
  readonly expectedIncarnationId: string;
  readonly clientBindingId: string;
}

export interface FolderSyncBatchRegistration extends FolderSyncCaller {
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly idempotencyKey: string;
  readonly registrationHash: string;
  readonly manifestHash: string;
  readonly operations: readonly FolderSyncRegisteredOperation[];
}

export interface FolderSyncBatchStaging extends FolderSyncCaller {
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly idempotencyKey: string;
  readonly registrationHash: string;
  readonly manifestHash: string;
  readonly operationCount: number;
}

export interface FolderSyncBindingLookup {
  readonly principalId: string;
  readonly bindingId: string;
}

export interface FolderSyncBatchLookup {
  readonly principalId: string;
  readonly bindingId: string;
  readonly batchId: string;
}

export interface FolderSyncBatchSeal extends FolderSyncBatchLookup, FolderSyncCaller {
  readonly incarnationId: string;
  readonly manifestHash: string;
}

export interface FolderSyncBatchAcknowledgment extends FolderSyncBatchSeal {
  readonly summaryDigest: string;
}

export interface FolderSyncBatchPage extends FolderSyncBatchLookup, FolderSyncCaller {
  readonly incarnationId: string;
  readonly page: number;
  readonly pageHash: string;
  readonly operationCount: number;
  readonly operations: string;
  readonly maxManifestBytes: number;
}

export interface FolderSyncFinalizeLookup extends FolderSyncBatchLookup {
  readonly incarnationId: string;
}

export interface FolderSyncFinalizeHead {
  readonly manifestHash: string;
  readonly compacted: boolean;
  readonly staging: boolean;
  readonly operationCount: number;
  readonly pagesReceived: number;
}

export interface FolderSyncStagedPagesLookup extends FolderSyncFinalizeLookup {
  readonly pagesReceived: number;
}

export type FolderSyncStagedPagesResult =
  | { readonly state: 'complete'; readonly pages: readonly string[] }
  | { readonly state: 'incomplete' }
  | { readonly state: 'changed' };

export interface FolderSyncBatchFinalization extends FolderSyncBatchLookup, FolderSyncCaller {
  readonly incarnationId: string;
  readonly manifestHash: string;
  readonly pages: number;
  readonly operations: readonly FolderSyncRegisteredOperation[];
}

export type FolderSyncStoreRefusal =
  | { readonly ok: false; readonly reason: 'binding-not-found' }
  | { readonly ok: false; readonly reason: 'batch-not-found' }
  | { readonly ok: false; readonly reason: 'binding-revoked' }
  | { readonly ok: false; readonly reason: 'stale-incarnation'; readonly incarnationId: string }
  | { readonly ok: false; readonly reason: 'batch-active'; readonly activeBatchId: string }
  | { readonly ok: false; readonly reason: 'idempotency-conflict' }
  | { readonly ok: false; readonly reason: 'manifest-mismatch' }
  | { readonly ok: false; readonly reason: 'summary-mismatch' }
  | { readonly ok: false; readonly reason: 'batch-not-terminal' }
  | { readonly ok: false; readonly reason: 'replacement-conflict' }
  | { readonly ok: false; readonly reason: 'batch-staging' }
  | { readonly ok: false; readonly reason: 'page-out-of-order' }
  | { readonly ok: false; readonly reason: 'manifest-too-large' }
  | { readonly ok: false; readonly reason: 'page-conflict' }
  | { readonly ok: false; readonly reason: 'manifest-incomplete' }
  | { readonly ok: false; readonly reason: 'batch-closed' };

type Refused<Reason extends FolderSyncStoreRefusal['reason']> = Extract<
  FolderSyncStoreRefusal,
  { readonly reason: Reason }
>;

export type FolderSyncBindingResult =
  | { readonly ok: true; readonly binding: FolderSyncBindingRecord; readonly created: boolean }
  | Refused<'binding-revoked'>;

export type FolderSyncReplacementResult =
  | {
      readonly ok: true;
      readonly replaced: FolderSyncBindingRecord;
      readonly sealedBatch?: FolderSyncBatchRecord;
      readonly binding: FolderSyncBindingRecord;
    }
  | Refused<'binding-not-found' | 'stale-incarnation' | 'replacement-conflict'>;

export type FolderSyncBatchRegistrationResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<
      | 'binding-not-found'
      | 'binding-revoked'
      | 'stale-incarnation'
      | 'batch-active'
      | 'idempotency-conflict'
    >;

export type FolderSyncBatchStagingResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<
      | 'binding-not-found'
      | 'binding-revoked'
      | 'stale-incarnation'
      | 'batch-active'
      | 'idempotency-conflict'
    >;

export type FolderSyncBatchPageResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<
      | 'binding-not-found'
      | 'batch-not-found'
      | 'binding-revoked'
      | 'stale-incarnation'
      | 'page-out-of-order'
      | 'page-conflict'
      | 'batch-closed'
      | 'manifest-too-large'
    >;

export type FolderSyncFinalizeHeadResult =
  | ({ readonly ok: true } & FolderSyncFinalizeHead)
  | Refused<'binding-not-found' | 'batch-not-found' | 'stale-incarnation'>;

export type FolderSyncBatchFinalizationResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<
      | 'binding-not-found'
      | 'batch-not-found'
      | 'binding-revoked'
      | 'stale-incarnation'
      | 'manifest-mismatch'
      | 'manifest-incomplete'
      | 'batch-closed'
    >;

export interface FolderSyncOperationRead extends FolderSyncBatchLookup {
  readonly incarnationId: string;
  readonly operationId: string;
}

export type FolderSyncOperationReadResult =
  | {
      readonly ok: true;
      readonly kind: FolderSyncOperationKind;
      readonly operationHash: string;
      readonly descriptor: string;
      readonly state: FolderSyncOperationRecord['state'];
    }
  | Refused<
      | 'binding-not-found'
      | 'batch-not-found'
      | 'binding-revoked'
      | 'stale-incarnation'
      | 'batch-staging'
      | 'batch-closed'
    >
  | { readonly ok: false; readonly reason: 'operation-not-found' };

export type FolderSyncBatchReadResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<'binding-not-found' | 'batch-not-found'>;

export type FolderSyncBatchSealResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<'binding-not-found' | 'batch-not-found' | 'stale-incarnation' | 'manifest-mismatch'>;

export type FolderSyncBatchAcknowledgmentResult =
  | { readonly ok: true; readonly batch: FolderSyncBatchRecord }
  | Refused<
      | 'binding-not-found'
      | 'batch-not-found'
      | 'stale-incarnation'
      | 'manifest-mismatch'
      | 'batch-not-terminal'
      | 'batch-staging'
      | 'summary-mismatch'
    >;

export interface FolderSyncOperationRef {
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly batchId: string;
  readonly operationId: string;
  readonly operationHash: string;
}

export interface FolderSyncExecutableOperation {
  readonly ref: FolderSyncOperationRef;
  readonly kind: FolderSyncOperationKind;
  readonly descriptor: string;
  readonly sequence: number;
  readonly executionGeneration: number;
  readonly dependencies: readonly string[];
  readonly produced: readonly string[];
}

export interface FolderSyncReceiptRecord {
  readonly ref: FolderSyncOperationRef;
  readonly receipt: FolderSyncReceipt;
  readonly cleanup: 'pending' | 'complete';
}

export interface FolderSyncRefusalRecord {
  readonly ref: FolderSyncOperationRef;
  readonly reason: Exclude<FolderSyncOperationRefusalReason, 'batch_sealed'>;
}

export interface FolderSyncPredecessorLookup {
  readonly bindingId: string;
  readonly batchId: string;
  readonly predecessorId: string;
  readonly resource: FolderSyncGuardResource;
}

export interface FolderSyncOperationLookup {
  readonly bindingId: string;
  readonly batchId: string;
  readonly operationId: string;
}

export const FOLDER_SYNC_FENCE_REFUSALS = [
  'binding-not-found',
  'binding-revoked',
  'stale-incarnation',
  'batch-not-found',
  'batch-closed',
  'batch-staging',
  'operation-not-found',
  'operation-hash-mismatch',
  'operation-terminal',
  'dependency-not-applied',
  'dependency-refused',
  'predecessor-unavailable',
  'receipt-mismatch',
] as const;

export type FolderSyncFenceRefusal = (typeof FOLDER_SYNC_FENCE_REFUSALS)[number];

export class FolderSyncFenceError extends Error {
  readonly reason: FolderSyncFenceRefusal;

  constructor(reason: FolderSyncFenceRefusal, message: string) {
    super(message);
    this.name = 'FolderSyncFenceError';
    this.reason = reason;
  }
}

export interface FolderSyncFence {
  assertOperationExecutable(
    transaction: unknown,
    ref: FolderSyncOperationRef,
  ): FolderSyncExecutableOperation;
  recordOperationReceipt(transaction: unknown, record: FolderSyncReceiptRecord): void;
  recordOperationRefusal(transaction: unknown, record: FolderSyncRefusalRecord): void;
  readPredecessorPostState(transaction: unknown, lookup: FolderSyncPredecessorLookup): string;
  readOperationOutcome(
    transaction: unknown,
    lookup: FolderSyncOperationLookup,
  ): FolderSyncOperationRecord | undefined;
  completeOperationCleanup(transaction: unknown, lookup: FolderSyncOperationLookup): void;
}

export interface FolderSyncDocumentObservation {
  readonly docId: string;
  readonly epoch: string;
  readonly headSeq: number;
  readonly pathRevision: number;
  readonly deleted: boolean;
  readonly parentFolderId: string | null;
  readonly path: string;
}

export interface FolderSyncAssetObservation {
  readonly assetId: string;
  readonly contentRevision: number;
  readonly pathRevision: number;
  readonly deleted: boolean;
  readonly parentFolderId: string | null;
  readonly path: string;
  readonly sha256: string;
  readonly digestKind: 'sha256' | 'sha256-parts';
  readonly partSize: number | null;
  readonly byteLength: number;
  readonly contentType: string;
}

export type FolderSyncPathOccupant =
  | { readonly kind: 'document' | 'asset' | 'folder'; readonly itemId: string }
  | { readonly kind: 'symlink'; readonly itemId: string; readonly target: string }
  | null;

export interface FolderSyncPathObservation {
  readonly parent:
    | { readonly kind: 'root' }
    | { readonly kind: 'folder'; readonly folderId: string }
    | { readonly kind: 'missing' };
  readonly occupant: FolderSyncPathOccupant;
  readonly contested?: true;
}

export interface FolderSyncAncestorObservation {
  readonly path: string;
  readonly occupant: FolderSyncPathOccupant;
}

export interface FolderSyncCatalog {
  document(transaction: unknown, docId: string): FolderSyncDocumentObservation | undefined;
  asset(transaction: unknown, assetId: string): FolderSyncAssetObservation | undefined;
  path(transaction: unknown, path: string): FolderSyncPathObservation;
  ancestors(transaction: unknown, path: string): readonly FolderSyncAncestorObservation[];
  folderHolds(transaction: unknown, folderId: string): boolean;
}

export interface FolderSyncBindingLookup {
  readonly principalId: string;
  readonly bindingId: string;
}

export interface FolderSyncStore {
  readonly fence: FolderSyncFence;
  readonly catalog: FolderSyncCatalog;
  readBinding(lookup: FolderSyncBindingLookup): Promise<FolderSyncBindingRecord | undefined>;
  observe<T>(read: (transaction: unknown) => T): Promise<T>;
  write<T>(
    authority: BrainActionAuthority | undefined,
    body: (transaction: unknown) => T,
  ): Promise<T>;
  registerBinding(registration: FolderSyncBindingRegistration): Promise<FolderSyncBindingResult>;
  replaceBinding(replacement: FolderSyncBindingReplacement): Promise<FolderSyncReplacementResult>;
  registerBatch(
    registration: FolderSyncBatchRegistration,
  ): Promise<FolderSyncBatchRegistrationResult>;
  stageBatch(staging: FolderSyncBatchStaging): Promise<FolderSyncBatchStagingResult>;
  putBatchPage(page: FolderSyncBatchPage): Promise<FolderSyncBatchPageResult>;
  readFinalizeHead(lookup: FolderSyncFinalizeLookup): Promise<FolderSyncFinalizeHeadResult>;
  readStagedPages(lookup: FolderSyncStagedPagesLookup): Promise<FolderSyncStagedPagesResult>;
  finalizeBatch(
    finalization: FolderSyncBatchFinalization,
  ): Promise<FolderSyncBatchFinalizationResult>;
  readBatch(lookup: FolderSyncBatchLookup): Promise<FolderSyncBatchReadResult>;
  readOperation(lookup: FolderSyncOperationRead): Promise<FolderSyncOperationReadResult>;
  sealBatch(seal: FolderSyncBatchSeal): Promise<FolderSyncBatchSealResult>;
  acknowledgeBatch(
    acknowledgment: FolderSyncBatchAcknowledgment,
  ): Promise<FolderSyncBatchAcknowledgmentResult>;
  refuseOperation(
    record: FolderSyncRefusalRecord & { readonly authority?: BrainActionAuthority },
  ): Promise<void>;
}
