export {
  type BranchLock,
  type BranchLockClock,
  type BranchLockDecision,
  type BranchLockEvent,
  type BranchLockObservation,
  type BranchLockPending,
  type BranchLockPendingKind,
  type BranchLockSwitch,
  type BranchPauseReason,
  decideBranchLock,
  NO_BRANCH_LOCK,
  parseBranchLock,
  switchBranchLock,
} from './branch-lock.ts';
export type {
  GitCoverageAssociation,
  GitCoverageDiscovery,
  GitCoverageIssue,
  GitHeadState,
  GitSubmoduleFinding,
} from './discovery.ts';
export { observeGitCoverageFromFiles } from './file-discovery.ts';
export type { GitAssociationPolicy, GitBindingPolicy } from './policy.ts';
