import type {
  CloudFolderReviewFailureCode,
  CloudFolderReviewStaleReason,
  CloudFolderReviewUncheckedWhy,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { SettlerPhase } from './activity-settler.ts';
import type { OperationVariant } from './approved-batch.ts';
import type { SafetyStatus } from './binding-safety/safety-model.ts';
import type { ReviewPage, ReviewSnapshot } from './review-snapshot.ts';

export interface ReviewExpectation {
  readonly bindingId: string;
  readonly generation: number;
}

export interface ReviewRevisionExpectation extends ReviewExpectation {
  readonly reviewId: string;
  readonly revision: string;
}

export interface ReviewPageRequest extends ReviewExpectation {
  readonly revision?: string;
  readonly cursor?: string | null;
}

export type ReviewRefusalReason =
  | 'busy'
  | 'stopping'
  | 'wrong-binding'
  | 'stale'
  | 'no-review'
  | 'review-mismatch'
  | 'review-stale'
  | 'settling'
  | 'not-zero-change'
  | 'root-unavailable'
  | 'upgrade-required'
  | 'too-large'
  | 'interrupted'
  | 'invalid-cursor'
  | 'stale-cursor'
  | 'persist-failed'
  | 'failed';

export type ReviewStaleness = CloudFolderReviewStaleReason;

export interface ReviewSummary {
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly createdAtMs: number;
  readonly detectorVersion: number;
  readonly counts: ReviewSnapshot['counts'];
  readonly classification: ReviewSnapshot['classification'];
  readonly zeroChange: boolean;
  readonly dependenciesPending: boolean;
  readonly keptPausedAtMs: number | null;
  readonly stale: boolean | null;
}

export type ReviewFreshness =
  | {
      readonly checked: true;
      readonly stale: boolean;
      readonly reasons: readonly ReviewStaleness[];
    }
  | {
      readonly checked: false;
      readonly why: CloudFolderReviewUncheckedWhy;
      readonly failureCode?: CloudFolderReviewFailureCode;
    };

export interface SettlingDetail {
  readonly phase: SettlerPhase;
  readonly generation: number;
  readonly outboundOpen: boolean;
  readonly waitingSinceMs: number | null;
  readonly activePath: string | null;
  readonly pendingRelevance: number;
  readonly rescanRequired: boolean;
  readonly hintCount: number;
}

export interface ReviewEventSummary {
  readonly reviewId: string | null;
  readonly revision: string | null;
  readonly sequence: number | null;
  readonly counts: ReviewSnapshot['counts'] | null;
  readonly stale: boolean | null;
  readonly zeroChange: boolean | null;
}

interface ReviewCommandBase {
  readonly status: SafetyStatus;
  readonly review: ReviewSummary | null;
}

export type ReviewCommandRefusal = ReviewCommandBase & {
  readonly ok: false;
  readonly reason: ReviewRefusalReason;
  readonly message: string;
  readonly staleReasons?: readonly ReviewStaleness[];
  readonly failureCode?: CloudFolderReviewFailureCode;
  readonly missingVariants?: readonly OperationVariant[];
};

export type ReviewCommandResult<T extends object = object> =
  | (ReviewCommandBase & { readonly ok: true } & T)
  | ReviewCommandRefusal;

export type ReviewStatusResult = ReviewCommandResult<{
  readonly freshness: ReviewFreshness | null;
  readonly settling: SettlingDetail;
  readonly history: readonly { readonly revision: string; readonly sequence: number }[];
}>;

export type ReviewPageResult = ReviewCommandResult<{ readonly page: ReviewPage }>;

export type ReviewKeepPausedResult = ReviewCommandResult<{ readonly keptPausedAtMs: number }>;
