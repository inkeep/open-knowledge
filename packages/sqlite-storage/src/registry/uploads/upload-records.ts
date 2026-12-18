import type {
  StoredUploadState,
  UploadChannel,
  UploadDigest,
  UploadEndReason,
  UploadIntake,
  UploadMode,
} from '@inkeep/openknowledge-core/uploads';
import type {
  DocId,
  DocMutationAttribution,
  FolderSyncExecutableBit,
  WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../../db/contract.ts';
import type { AssetVersionSource, UploadRecordEndCause } from '../../db/schema.ts';
import type { AssetRecordRef, AssetRecordRefusal } from '../asset-records.ts';
import type { UploadAssembledResult } from './assembled-marker.ts';
import type { UploadEffects, UploadEventKind, UploadRefusal } from './transitions.ts';

export interface UploadRecord {
  readonly uploadId: string;
  readonly assetId: string;
  readonly replaceExpectedEtag: string | null;
  readonly state: StoredUploadState;
  readonly reason: UploadEndReason | null;
  readonly endCause: UploadRecordEndCause | null;
  readonly mode: UploadMode;
  readonly declaredSize: number;
  readonly declaredContentType: string;
  readonly declaredExt: string;
  readonly demotedFromDocId: string | null;
  readonly admittedExt: string | null;
  readonly admittedContentType: string | null;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly sha256Claim: string | null;
  readonly storedKey: string | null;
  readonly r2UploadId: string | null;
  readonly partSize: number;
  readonly partCount: number;
  readonly uploadedBy: string;
  readonly uploadedVia: string | null;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly result: string | null;
  readonly createdAt: number;
  readonly lastProgressAt: number;
  readonly expiresAt: number;
  readonly hardExpiresAt: number;
  readonly endedAt: number | null;
  readonly abortAfter: number | null;
  readonly usageBefore: UploadStorageUsage | null;
  readonly channel: UploadChannel | null;
  readonly requestId: string | null;
  readonly agentHold: boolean;
  readonly partSha256Claims: readonly string[] | null;
  readonly partToken: UploadPartTokenRecord | null;
  readonly supersededPartTokenHash: string | null;
  readonly folderSync?: UploadFolderSyncAssociation;
}

export interface UploadFolderSyncAssociation {
  readonly bindingId: string;
  readonly batchId: string;
  readonly operationId: string;
}

export interface UploadPartTokenRecord {
  readonly hash: string;
  readonly expiresAt: number;
  readonly subject: string;
  readonly grantId?: string;
  readonly ownerId: string;
}

export interface AdmittedUploadRecord extends UploadRecord {
  readonly usageBefore: UploadStorageUsage;
}

export interface UploadPartRecord {
  readonly partNumber: number;
  readonly size: number | null;
  readonly sha256: string | null;
  readonly r2Etag: string | null;
  readonly receivedAt: number | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: number | null;
}

export interface UploadCaps {
  readonly perMember: number;
  readonly perBrain: number;
}

export interface UploadQuota {
  readonly limitBytes: number;
}

export interface UploadStorageUsage {
  readonly committedBytes: number;
  readonly reservedBytes: number;
}

export function storageQuotaExceeded(
  usage: UploadStorageUsage,
  requestedBytes: number,
  quota: UploadQuota,
): { readonly usedBytes: number; readonly limitBytes: number } | undefined {
  const usedBytes = usage.committedBytes + usage.reservedBytes;
  if (requestedBytes === 0 || usedBytes + requestedBytes <= quota.limitBytes) return undefined;
  return { usedBytes, limitBytes: quota.limitBytes };
}

interface UploadReserveCommon {
  readonly assertCurrent: () => void;
  readonly refusesNewUpload?: () => boolean;
  readonly uploadId: string;
  readonly now: number;
  readonly expiresAt: number;
  readonly hardExpiresAt: number;
  readonly declaredSize: number;
  readonly declaredContentType: string;
  readonly declaredExt: string;
  readonly mode: UploadMode;
  readonly partSize: number;
  readonly partCount: number;
  readonly uploadedBy: string;
  readonly uploadedVia: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly requestHash: string;
  readonly formerRequestHashes?: readonly string[];
  readonly caps: UploadCaps;
  readonly quota: UploadQuota;
  readonly channel?: UploadChannel;
  readonly attempt?: UploadRequestAttempt;
  readonly agentHold?: boolean;
  readonly partSha256Claims?: readonly string[];
  readonly partToken?: UploadPartTokenRecord;
}

export interface UploadRequestAttempt {
  readonly requestId: string;
  readonly dedupedResult: (asset: AssetRecordRef) => string;
}

export interface UploadRequestPageAnswer {
  readonly uploadId: string;
  readonly requestId: string;
  readonly documentId: DocId;
  readonly size: number;
  readonly channel: UploadChannel;
  readonly uploadedBy: string;
  readonly uploadedVia: string | undefined;
  readonly result: (path: string, name: string) => string;
  readonly now: number;
}

export type UploadRequestPageAnswerResult =
  | { readonly kind: 'recorded'; readonly upload: UploadRecord }
  | { readonly kind: 'document-not-found' }
  | { readonly kind: 'folder-not-found' };

export type UploadReserveTarget =
  | {
      readonly kind: 'create';
      readonly assetId: string;
      readonly folder: string;
      readonly filename: string;
      readonly intake?: UploadIntake | undefined;
      readonly matchCollisionCandidates?: true | undefined;
      readonly demotesPage?: true | undefined;
      readonly sha256Claim: string | undefined;
    }
  | {
      readonly kind: 'replace';
      readonly assetId: string;
      readonly expectedEtag: string;
      readonly sha256Claim?: string;
    }
  | {
      readonly kind: 'folder-sync';
      readonly assetId: string;
      readonly path: string;
      readonly filename: string;
      readonly storedKey: string;
      readonly association: UploadFolderSyncAssociation;
      readonly demotesPage?: true | undefined;
      readonly sha256Claim: string;
    };

export interface UploadReserveRequest extends UploadReserveCommon {
  readonly target: UploadReserveTarget;
}

export interface UploadKeyReplayRequest {
  readonly uploadedBy: string;
  readonly idempotencyKey: string;
  readonly agentHold: boolean;
  readonly descriptorsRequested: boolean;
  readonly requestHash: string;
  readonly formerRequestHashes?: readonly string[];
}

export type UploadBase = Omit<
  UploadRecord,
  | 'assetId'
  | 'replaceExpectedEtag'
  | 'parentFolderId'
  | 'name'
  | 'nameFold'
  | 'sha256Claim'
  | 'demotedFromDocId'
>;

export type UploadDirectEvent = Extract<
  UploadEventKind,
  | 'door-refused'
  | 'content-mismatch'
  | 'digest-mismatch'
  | 'expire'
  | 'abandon'
  | 'discard'
  | 'replace-target-gone'
  | 'folder-sync-release'
  | 'skill-scope-lost'
  | 'folder-delete'
>;

export interface UploadHeldObject {
  readonly r2UploadId: string | null;
  readonly storedKey: string | null;
}

export interface UploadAssembledObject extends UploadHeldObject {
  readonly storedKey: string;
}

export type UploadObjectSettlement =
  | { readonly kind: 'retry'; readonly at: number }
  | { readonly kind: 'multipart-forgotten' }
  | { readonly kind: 'released' }
  | { readonly kind: 'key-handed-off' };

export interface UploadPageImportWrite {
  readonly from: string | null;
  readonly to: string;
}

export interface UploadPartLeaseRequest {
  readonly uploadId: string;
  readonly partNumber: number;
  readonly partMatches?: (received: boolean) => boolean;
  readonly token: string;
  readonly leaseExpiresAt: number;
  readonly now: number;
  readonly agentHoldMs: number;
}

export type UploadReserveResult =
  | {
      readonly kind: 'created';
      readonly upload: AdmittedUploadRecord;
      readonly path: string;
      readonly previous?: UploadRecord;
    }
  | { readonly kind: 'replayed'; readonly upload: UploadRecord; readonly path: string }
  | { readonly kind: 'deduped'; readonly asset: AssetRecordRef }
  | { readonly kind: 'key-reused' }
  | { readonly kind: 'storage-limit-reached' }
  | { readonly kind: 'over-cap'; readonly scope: 'member'; readonly agentHolds?: number }
  | { readonly kind: 'over-cap'; readonly scope: 'project' }
  | {
      readonly kind: 'over-quota';
      readonly usedBytes: number;
      readonly reservedBytes: number;
      readonly limitBytes: number;
    }
  | { readonly kind: 'name-refused'; readonly reason: AssetRecordRefusal }
  | { readonly kind: 'name-refused'; readonly reason: 'case-clash'; readonly clashesWith: string }
  | { readonly kind: 'name-collision' }
  | { readonly kind: 'asset-not-found' }
  | { readonly kind: 'asset-uploading' }
  | { readonly kind: 'precondition-failed'; readonly current: AssetRecordRef };

export type UploadKeyReplay = Extract<
  UploadReserveResult,
  { readonly kind: 'replayed' } | { readonly kind: 'key-reused' }
>;

export interface UploadMove {
  readonly event: UploadEventKind;
  readonly before: UploadRecord;
  readonly after: UploadRecord;
  readonly effects: UploadEffects;
}

export type UploadEventResult =
  | ({ readonly kind: 'moved' } & UploadMove)
  | { readonly kind: 'unchanged'; readonly upload: UploadRecord }
  | { readonly kind: 'refused'; readonly refusal: UploadRefusal; readonly upload: UploadRecord }
  | { readonly kind: 'not-found' };

export interface UploadPartReceiptFields {
  readonly size: number;
  readonly sha256: string;
  readonly r2Etag: string | null;
  readonly receivedAt: number;
}

export type UploadLeaseResult =
  | { readonly kind: 'precondition-failed' }
  | {
      readonly kind: 'leased';
      readonly upload: UploadRecord;
      readonly retried: boolean;
      readonly prior: UploadPartReceiptFields | null;
    }
  | { readonly kind: 'busy'; readonly upload: UploadRecord; readonly retryAfterMs: number }
  | Exclude<UploadEventResult, { kind: 'moved' } | { kind: 'unchanged' }>;

export type UploadPartTokenResult =
  | { readonly kind: 'issued'; readonly upload: UploadRecord }
  | Exclude<UploadEventResult, { kind: 'moved' } | { kind: 'unchanged' }>;

export interface UploadPartReceipt {
  readonly uploadId: string;
  readonly partNumber: number;
  readonly token: string;
  readonly size: number;
  readonly sha256: string;
  readonly r2Etag: string | null;
  readonly admitted?: {
    readonly ext: string;
    readonly contentType: string;
    readonly storedKey: string | null;
  };
  readonly now: number;
  readonly idleExpiryMs: number;
  readonly agentHoldMs: number;
}

export type UploadRecordPartResult =
  | { readonly kind: 'recorded'; readonly upload: UploadRecord }
  | { readonly kind: 'lease-lost'; readonly upload: UploadRecord }
  | Exclude<UploadEventResult, { kind: 'moved' } | { kind: 'unchanged' }>;

export type UploadAttribution = Pick<DocMutationAttribution, 'actor' | 'session' | 'writer'> & {
  readonly onBehalfOf: string | null;
};

export type UploadVersionSource = Extract<
  AssetVersionSource,
  'upload' | 'synced-folder' | 'editor-save'
>;

export interface UploadCommitRequest {
  readonly assertCurrent: () => void;
  readonly uploadId: string;
  readonly digest: UploadDigest;
  readonly storedKey: string;
  readonly fallbackStoredKey?: string;
  readonly byteLength: number;
  readonly ext: string;
  readonly contentType: string;
  readonly now: number;
  readonly attribution?: UploadAttribution;
  readonly writer?: WriterActor;
  readonly declaredSource: UploadVersionSource;
  readonly result: (record: AssetRecordRef) => string;
}

export type UploadCommitResult =
  | {
      readonly kind: 'committed';
      readonly before: UploadRecord;
      readonly upload: UploadRecord;
      readonly record: AssetRecordRef;
      readonly replaced?: AssetRecordRef;
    }
  | { readonly kind: 'replayed'; readonly upload: UploadRecord }
  | { readonly kind: 'precondition-failed'; readonly current: AssetRecordRef }
  | { readonly kind: 'replace-target-gone' }
  | { readonly kind: 'folder-sync-staged'; readonly upload: UploadRecord }
  | Exclude<UploadEventResult, { kind: 'moved' } | { kind: 'unchanged' }>;

export type FolderSyncUploadTarget =
  | { readonly kind: 'create'; readonly path: string; readonly naming?: 'exact' | 'keep' }
  | { readonly kind: 'update'; readonly assetId: string };

export interface FolderSyncUploadPublication {
  readonly uploadId: string;
  readonly association: UploadFolderSyncAssociation;
  readonly target: FolderSyncUploadTarget;
  readonly digest: UploadDigest;
  readonly storedKey: string;
  readonly byteLength: number;
  readonly ext: string;
  readonly contentType: string;
  readonly now: number;
  readonly attribution: UploadAttribution;
  readonly declaredSourceOf: (upload: UploadRecord) => UploadVersionSource;
  readonly result: (record: AssetRecordRef) => string;
  readonly executable?: FolderSyncExecutableBit;
  readonly sql: (conn: BrainTransaction) => void;
  readonly complete: (conn: BrainTransaction, assetId: string) => void;
}

export type FolderSyncUploadPublicationResult =
  | {
      readonly kind: 'published';
      readonly upload: UploadRecord;
      readonly record: AssetRecordRef;
      readonly replaced?: AssetRecordRef;
    }
  | { readonly kind: 'not-staged' }
  | { readonly kind: 'name-refused' }
  | { readonly kind: 'destination-taken' }
  | { readonly kind: 'target-missing' };

export type UploadEntryState = { readonly state: 'uploading' | 'unfinished' };

export type HeldUploadEntry = UploadEntryState & { readonly name: string };

export interface UploadPrincipalDisplay {
  readonly displayName: string | null;
  readonly displayEmail: string | null;
}

export interface UploadPagePosition {
  readonly createdAt: number;
  readonly uploadId: string;
}

export interface UploadsStartedByQuery {
  readonly uploadedBy: string;
  readonly requestId?: string;
}

export interface UploadsStartedByPage {
  readonly items: readonly UploadRecord[];
  readonly next: UploadPagePosition | null;
}

export interface UploadRecords {
  reserveUpload(request: UploadReserveRequest): Promise<UploadReserveResult>;
  replayUploadKey(request: UploadKeyReplayRequest): Promise<UploadKeyReplay | undefined>;
  readUpload(uploadId: string): Promise<UploadRecord | undefined>;
  readUploadByKey(uploadedBy: string, key: string): Promise<UploadRecord | undefined>;
  readPrincipalDisplay(principalId: string): Promise<UploadPrincipalDisplay | undefined>;
  readUploadByPartTokenHash(hash: string): Promise<UploadRecord | undefined>;
  listUploadsStartedBy(
    query: UploadsStartedByQuery & {
      readonly after?: UploadPagePosition;
      readonly limit: number;
    },
  ): Promise<UploadsStartedByPage>;
  countUploadsStartedBy(query: UploadsStartedByQuery): Promise<number>;
  recordRequestPageAnswer(answer: UploadRequestPageAnswer): Promise<UploadRequestPageAnswerResult>;
  replaceUploadPartToken(
    uploadId: string,
    token: UploadPartTokenRecord,
  ): Promise<UploadPartTokenResult>;
  uploadPath(upload: UploadRecord): string | undefined;
  readUploadParts(uploadId: string): Promise<readonly UploadPartRecord[]>;
  settleUploadExpiry(uploadId: string, now: number): Promise<UploadEventResult>;
  applyUploadEvent(
    uploadId: string,
    event: UploadDirectEvent,
    now: number,
  ): Promise<UploadEventResult>;
  leaseUploadPart(input: UploadPartLeaseRequest): Promise<UploadLeaseResult>;
  releaseUploadPart(
    uploadId: string,
    partNumber: number,
    token: string,
    restore?: UploadPartReceiptFields,
  ): Promise<void>;
  recordUploadPart(receipt: UploadPartReceipt): Promise<UploadRecordPartResult>;
  setUploadMultipart(
    uploadId: string,
    r2UploadId: string,
    storedKey: string,
    now: number,
  ): Promise<boolean>;
  forgetUploadParts(uploadId: string, partNumbers: readonly number[]): Promise<void>;
  reclassifyUpload(
    uploadId: string,
    reclassified: { readonly ext: string; readonly contentType: string },
  ): Promise<UploadRecord | undefined>;
  commitUpload(request: UploadCommitRequest): Promise<UploadCommitResult>;
  publishFolderSyncUpload(
    request: FolderSyncUploadPublication,
  ): Promise<FolderSyncUploadPublicationResult>;
  markUploadAssembled(
    uploadId: string,
    r2UploadId: string,
    result: UploadAssembledResult,
  ): Promise<boolean>;
  startPageImport(uploadId: string, now: number, importing: string): Promise<UploadEventResult>;
  recordPageImport(uploadId: string, phase: UploadPageImportWrite): Promise<boolean>;
  storedKeyReferenced(storedKey: string): Promise<boolean>;
  storedKeyForDigest(digest: UploadDigest, ext: string): Promise<string | undefined>;
  settleAssembledObject(
    uploadId: string,
    held: UploadAssembledObject,
    byteLength: number,
  ): Promise<'charged' | 'released'>;
  readStorageUsage(): Promise<UploadStorageUsage>;
  dueUploadExpiries(now: number, limit: number): Promise<readonly string[]>;
  dueUploadExpiriesStartedBy(query: UploadsStartedByQuery, now: number): Promise<readonly string[]>;
  dueUploadAborts(now: number, limit: number): Promise<readonly UploadRecord[]>;
  settleObjectRelease(
    uploadId: string,
    held: UploadHeldObject,
    settlement: UploadObjectSettlement,
  ): Promise<void>;
  resolveUploadEntry(path: string): UploadEntryState | undefined;
  resolveUploadEntryById(assetId: string): HeldUploadEntry | undefined;
  onUploadsDiscarded(listener: (discards: readonly UploadMove[]) => void): () => void;
}
