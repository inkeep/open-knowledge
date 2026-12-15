import type { CloudFolderReviewFailureCode } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ReviewStaleness } from './review-commands.ts';
import type { ReviewOperation, ReviewSnapshot } from './review-snapshot.ts';

export const OPERATION_VARIANTS = [
  'document_create',
  'document_update',
  'document_rename',
  'document_delete',
  'asset_create',
  'asset_update',
  'asset_rename',
  'asset_delete',
] as const;

export type OperationVariant = (typeof OPERATION_VARIANTS)[number];

function variantOf(op: Pick<ReviewOperation, 'lane' | 'kind'>): OperationVariant {
  return `${op.lane}_${op.kind}`;
}

export function requiredVariants(snapshot: ReviewSnapshot): readonly OperationVariant[] {
  const needed = new Set(snapshot.operations.map(variantOf));
  return OPERATION_VARIANTS.filter((variant) => needed.has(variant));
}

export interface ApprovedBatchCapabilities {
  readonly executableVariants: readonly OperationVariant[];
}

export interface ApprovedBatch {
  readonly bindingId: string;
  readonly safetyGeneration: number;
  readonly snapshot: ReviewSnapshot;
}

export type ApprovedBatchOutcome =
  | {
      readonly kind: 'upgrade-required';
      readonly missingVariants: readonly OperationVariant[];
      readonly message: string;
    }
  | { readonly kind: 'applied' }
  | { readonly kind: 'too-large'; readonly message: string }
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly failureCode: CloudFolderReviewFailureCode;
    }
  | { readonly kind: 'stale'; readonly staleReasons: readonly ReviewStaleness[] }
  | {
      readonly kind: 'interrupted';
      readonly message: string;
    };

export interface ApprovedBatchRunner {
  capabilities(): ApprovedBatchCapabilities;
  run(batch: ApprovedBatch): Promise<ApprovedBatchOutcome>;
}

const NO_EXECUTABLE_VARIANTS: ApprovedBatchCapabilities = Object.freeze({
  executableVariants: Object.freeze([]),
});

const CONDITIONAL_OPERATIONS_UNAVAILABLE =
  'the cloud cannot apply reviewed changes as conditional operations yet; folder sync stays paused';

export const unavailableBatchRunner: ApprovedBatchRunner = Object.freeze({
  capabilities: () => NO_EXECUTABLE_VARIANTS,
  run: async (batch: ApprovedBatch): Promise<ApprovedBatchOutcome> => ({
    kind: 'upgrade-required',
    missingVariants: requiredVariants(batch.snapshot),
    message: CONDITIONAL_OPERATIONS_UNAVAILABLE,
  }),
});
