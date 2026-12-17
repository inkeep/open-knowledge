import type {
  CloudAssetUploadPauseCause,
  CloudFolderAutomaticRecovery,
  CloudFolderConflictShape,
  CloudFolderNoticeReason,
  CloudFolderRepairOutcome,
  CloudFolderStuckDoc,
  CloudFolderStuckOwner,
  CloudFolderStuckReason,
  CloudFolderUnstuckHow,
  CloudFolderUploadRecheckResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS } from '@inkeep/openknowledge-core/desktop-bridge';
import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { HoldReason } from './asset-model.ts';
import type { SafetyStatus } from './binding-safety/safety-model.ts';
import type { ReviewEventSummary, SettlingDetail } from './review-commands.ts';

export type StuckReason = CloudFolderStuckReason;
export type StuckOwner = CloudFolderStuckOwner;
export type ConflictShape = CloudFolderConflictShape;
export type UnstuckHow = CloudFolderUnstuckHow;
export type RepairOutcome = CloudFolderRepairOutcome;

export const UPLOAD_RECHECK_RESULTS = CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS;
export type UploadRecheckResult = CloudFolderUploadRecheckResult;

export type UploadPauseCause = CloudAssetUploadPauseCause;

export type UploadFileStatus =
  | { readonly kind: 'settling' }
  | { readonly kind: 'waiting-for-connection' }
  | { readonly kind: 'pending-rename'; readonly from: string }
  | { readonly kind: 'pending-delete' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'leg-paused'; readonly cause: UploadPauseCause }
  | { readonly kind: 'held'; readonly reason: HoldReason; readonly cloudCopyKept?: true }
  | { readonly kind: 'gone' };

export const OUTSTANDING_UPLOAD_STATUS: Readonly<Record<UploadFileStatus['kind'], boolean>> = {
  settling: true,
  'waiting-for-connection': true,
  'pending-rename': true,
  'pending-delete': true,
  retrying: true,
  'leg-paused': true,
  held: false,
  gone: false,
};

export type DaemonEvent =
  | { readonly kind: 'scan'; readonly done: number; readonly total: number }
  | { readonly kind: 'recovering'; readonly done: number; readonly total: number }
  | { readonly kind: 'server-index'; readonly total: number }
  | { readonly kind: 'incoming'; readonly remaining: number }
  | {
      readonly kind: 'materialized';
      readonly documentPath: string;
      readonly relPath: string;
      readonly initial: boolean;
    }
  | { readonly kind: 'pushed'; readonly documentPath: string; readonly relPath: string }
  | { readonly kind: 'acked'; readonly documentPath: string; readonly relPath: string }
  | { readonly kind: 'push-dropped'; readonly documentPath: string; readonly relPath: string }
  | { readonly kind: 'created'; readonly documentPath: string; readonly relPath: string }
  | { readonly kind: 'upload-status'; readonly relPath: string; readonly status: UploadFileStatus }
  | {
      readonly kind: 'upload-created';
      readonly relPath: string;
      readonly reservedPath: string;
      readonly uploadId: string | null;
      readonly deduped: boolean;
    }
  | { readonly kind: 'upload-settled'; readonly relPath: string; readonly finalPath: string }
  | { readonly kind: 'upload-limits'; readonly limits: UploadLimits }
  | {
      readonly kind: 'renamed';
      readonly from: string;
      readonly to: string;
      readonly direction: 'local' | 'remote';
    }
  | {
      readonly kind: 'deleted';
      readonly relPath: string;
      readonly direction: 'local' | 'remote';
      readonly trashedPath: string | null;
    }
  | ({ readonly kind: 'doc-stuck' } & CloudFolderStuckDoc)
  | {
      readonly kind: 'doc-unstuck';
      readonly incidentId: string;
      readonly documentPath: string;
      readonly relPath: string;
      readonly how: UnstuckHow;
    }
  | { readonly kind: 'reachability'; readonly reachable: boolean; readonly detail: string | null }
  | { readonly kind: 'recovery-capability'; readonly capability: CloudFolderAutomaticRecovery }
  | {
      readonly kind: 'repair';
      readonly scope: 'file' | 'folder';
      readonly documentPath: string | null;
      readonly outcome: RepairOutcome;
    }
  | {
      readonly kind: 'notice';
      readonly reason: Exclude<CloudFolderNoticeReason, 'write-target-refused'>;
      readonly doc: string | null;
      readonly detail: string | null;
    }
  | { readonly kind: 'drained' }
  | { readonly kind: 'undrained' }
  | ({
      readonly kind: 'safety';
      readonly clientOutdated?: boolean;
      readonly settling?: SettlingDetail;
      readonly review?: ReviewEventSummary | null;
    } & SafetyStatus &
      SafetyOutcomeFields)
  | { readonly kind: 'auth-error'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string; readonly documentPath: string | null };

interface SafetyOutcomeCounts {
  readonly applied: number;
  readonly refused: number;
  readonly checking: number;
  readonly notAttempted: number;
  readonly interrupted: boolean;
}

export interface SafetyOutcomeFields {
  readonly pendingOutcomeCount?: number;
  readonly outcomes?: SafetyOutcomeCounts | null;
}

export type DaemonEventListener = (event: DaemonEvent) => void;
