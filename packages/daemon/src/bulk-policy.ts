export const DETECTOR_POLICY_VERSION = 2;

export const DETECTOR_POLICY = Object.freeze({
  version: DETECTOR_POLICY_VERSION,
  quietMs: 1000,
  maxDirtyPathHints: 4096,
  destructiveMinimum: 50,
} as const);

export interface BulkCounts {
  readonly deleted: number;
  readonly edited: number;
}

export interface BulkClassification {
  readonly policyVersion: typeof DETECTOR_POLICY_VERSION;
  readonly reviewRequired: boolean;
  readonly counts: BulkCounts;
}

export function classifyBulk(counts: BulkCounts): BulkClassification {
  const { deleted, edited } = counts;
  return Object.freeze({
    policyVersion: DETECTOR_POLICY_VERSION,
    reviewRequired: deleted + edited >= DETECTOR_POLICY.destructiveMinimum,
    counts: Object.freeze({ deleted, edited }),
  });
}
