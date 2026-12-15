import { isAbsolute } from 'node:path';

export const BINDING_RETIREMENT_CAUSES = ['turned-off', 'changed-folder', 'removed'] as const;

export type BindingRetirementCause = (typeof BINDING_RETIREMENT_CAUSES)[number];

const RETIREMENT_CAUSE_SET: ReadonlySet<string> = new Set(BINDING_RETIREMENT_CAUSES);

export function isBindingRetirementCause(value: unknown): value is BindingRetirementCause {
  return typeof value === 'string' && RETIREMENT_CAUSE_SET.has(value);
}

export interface RetiredCloudFolderBinding {
  readonly projectUrl: string;
  readonly folder: string;
  readonly principalId: string | null;
  readonly stateDir: string;
  readonly workspaceId: string;
  readonly retiredAt: number;
  readonly cause: BindingRetirementCause;
}

export function isRetiredCloudFolderBinding(value: unknown): value is RetiredCloudFolderBinding {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.projectUrl === 'string' &&
    entry.projectUrl !== '' &&
    typeof entry.folder === 'string' &&
    isAbsolute(entry.folder) &&
    (entry.principalId === null || typeof entry.principalId === 'string') &&
    typeof entry.stateDir === 'string' &&
    isAbsolute(entry.stateDir) &&
    typeof entry.workspaceId === 'string' &&
    entry.workspaceId !== '' &&
    typeof entry.retiredAt === 'number' &&
    Number.isFinite(entry.retiredAt) &&
    isBindingRetirementCause(entry.cause)
  );
}

export interface RetiredBindingStore {
  list(): readonly RetiredCloudFolderBinding[];
  retire(record: RetiredCloudFolderBinding): void;
  forget(brainUrl: string, stateDir: string): void;
}

export interface DisabledCustodyTarget {
  readonly stateDir: string;
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly principalId: string | null;
  readonly cause: BindingRetirementCause;
}

export type DisabledCustodyOutcome = 'held' | 'already-held' | 'no-custody';

export type DisableCustody = (target: DisabledCustodyTarget) => Promise<DisabledCustodyOutcome>;

export type ReenabledCustodyTarget = Pick<
  DisabledCustodyTarget,
  'stateDir' | 'workspaceId' | 'principalId'
>;

export type ReenabledCustodyOutcome = 'reenabled' | 'not-held' | 'no-custody' | 'not-owned';

export type ReenableCustody = (target: ReenabledCustodyTarget) => Promise<ReenabledCustodyOutcome>;

export type RetiredRecoveryOutcome =
  | { readonly kind: 'unavailable'; readonly reason: 'not-implemented' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'settled' };

export interface RetiredBindingRecovery {
  recover(
    record: RetiredCloudFolderBinding,
    headers: Readonly<Record<string, string>>,
  ): Promise<RetiredRecoveryOutcome>;
}

export const UNIMPLEMENTED_RETIRED_RECOVERY: RetiredBindingRecovery = {
  recover: async () => ({ kind: 'unavailable', reason: 'not-implemented' }),
};

export type RetiredRecoveryState =
  | 'not-attempted'
  | 'not-implemented'
  | 'pending'
  | 'settled'
  | 'access-required'
  | 'failed';

export interface RetiredFolderState {
  readonly projectUrl: string;
  readonly folder: string;
  readonly cause: BindingRetirementCause;
  readonly retiredAt: number;
  readonly sync: 'off';
  readonly recovery: RetiredRecoveryState;
}

export function retiredRecoveryState(outcome: RetiredRecoveryOutcome): RetiredRecoveryState {
  switch (outcome.kind) {
    case 'unavailable':
      return 'not-implemented';
    case 'pending':
    case 'settled':
      return outcome.kind;
  }
}
