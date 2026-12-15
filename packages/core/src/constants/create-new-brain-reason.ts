export type CreateNewBrainFailureReason =
  | 'invalid-args'
  | 'nested-project'
  | 'target-not-empty'
  | 'mkdir-failed'
  | 'init-failed'
  | 'discovery-failed';

export const CREATE_NEW_BRAIN_FAILURE_REASONS = [
  'invalid-args',
  'nested-project',
  'target-not-empty',
  'mkdir-failed',
  'init-failed',
  'discovery-failed',
] as const satisfies readonly CreateNewBrainFailureReason[];
