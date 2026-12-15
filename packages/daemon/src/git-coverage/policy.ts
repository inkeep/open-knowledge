import { randomUUID } from 'node:crypto';
import { type FsIdentity, sameFsIdentity } from '../fs-identity.ts';
import type {
  GitCoverageAssociation,
  GitCoverageDiscovery,
  GitCoverageIssue,
  GitCoverageIssueReason,
  GitHeadState,
  GitRepositoryIdentity,
  GitSubmoduleFinding,
  GitWorktreeLayout,
} from './discovery.ts';

const GIT_BINDING_POLICY_VERSION = 1;

export interface GitAssociationPolicy {
  readonly id: string;
  readonly coverageRoot: string;
  readonly layout: GitWorktreeLayout;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly identity: GitRepositoryIdentity;
  readonly branchRef: string;
  readonly hasResolvedCommit: boolean;
}

export interface GitBindingPolicy {
  readonly version: typeof GIT_BINDING_POLICY_VERSION;
  readonly revision: number;
  readonly associations: readonly GitAssociationPolicy[];
}

export type GitSelectionBlocker =
  | { readonly kind: 'detached'; readonly coverageRoot: string }
  | { readonly kind: 'submodule'; readonly finding: GitSubmoduleFinding }
  | {
      readonly kind: 'unverified';
      readonly cause: GitCoverageIssueReason | 'head-unreadable' | 'operation-in-progress';
      readonly coverageRoot: string | null;
      readonly absPath: string | null;
      readonly detail: string | null;
    };

export interface GitAssociationProposal {
  readonly coverageRoot: string;
  readonly relation: GitCoverageAssociation['relation'];
  readonly layout: GitWorktreeLayout;
  readonly worktreeRoot: string;
  readonly head: GitHeadState;
  readonly suggestedRef: string | null;
  readonly selectableRefs: readonly string[];
}

export interface GitBranchProposal {
  readonly confirmable: boolean;
  readonly associations: readonly GitAssociationProposal[];
  readonly blockers: readonly GitSelectionBlocker[];
}

export interface GitBranchSelection {
  readonly coverageRoot: string;
  readonly branchRef: string;
}

export interface ConfirmBranchSelectionOptions {
  readonly previous?: GitBindingPolicy | null;
  readonly newAssociationId?: () => string;
}

export type GitSelectionProblem =
  | { readonly kind: 'blocked'; readonly blocker: GitSelectionBlocker }
  | { readonly kind: 'missing-selection'; readonly coverageRoot: string }
  | { readonly kind: 'unknown-coverage'; readonly coverageRoot: string }
  | { readonly kind: 'duplicate-selection'; readonly coverageRoot: string }
  | { readonly kind: 'invalid-ref'; readonly coverageRoot: string; readonly branchRef: string }
  | { readonly kind: 'ref-not-found'; readonly coverageRoot: string; readonly branchRef: string };

export type GitSelectionConfirmation =
  | { readonly kind: 'confirmed'; readonly policy: GitBindingPolicy }
  | { readonly kind: 'rejected'; readonly problems: readonly GitSelectionProblem[] };

type GitCoverageSelectionCause =
  | 'new-coverage'
  | 'replaced-coverage'
  | 'governing-repository-changed'
  | 'removed-coverage';

export type GitHoldReason =
  | {
      readonly kind: 'selection-required';
      readonly cause: 'no-policy';
      readonly coverageRoot: null;
    }
  | {
      readonly kind: 'selection-required';
      readonly cause: GitCoverageSelectionCause;
      readonly coverageRoot: string;
    }
  | {
      readonly kind: 'branch-mismatch';
      readonly coverageRoot: string;
      readonly expectedRef: string;
      readonly actualRef: string;
    }
  | { readonly kind: 'detached'; readonly coverageRoot: string; readonly expectedRef: string }
  | {
      readonly kind: 'unverified';
      readonly cause: GitCoverageIssueReason | 'head-unreadable';
      readonly coverageRoot: string | null;
      readonly absPath: string | null;
      readonly detail: string | null;
    }
  | {
      readonly kind: 'repository-unavailable';
      readonly coverageRoot: string;
      readonly expectedRef: string;
    }
  | {
      readonly kind: 'established-ref-missing';
      readonly coverageRoot: string;
      readonly expectedRef: string;
    }
  | { readonly kind: 'submodule-unsupported'; readonly finding: GitSubmoduleFinding };

export type GitEligibility =
  | { readonly kind: 'eligible'; readonly updatedPolicy: GitBindingPolicy | null }
  | {
      readonly kind: 'held';
      readonly reasons: readonly GitHoldReason[];
      readonly updatedPolicy: GitBindingPolicy | null;
    };

const BRANCH_REF_PREFIX = 'refs/heads/';

export function proposeBranchSelection(discovery: GitCoverageDiscovery): GitBranchProposal {
  const blockers = coverageBlockers(discovery);
  const associations = discovery.associations.map((association): GitAssociationProposal => {
    const { head } = association;
    if (head.kind === 'detached') {
      blockers.push({ kind: 'detached', coverageRoot: association.coverageRoot });
    }
    if (head.kind === 'unreadable') {
      blockers.push({
        kind: 'unverified',
        cause: 'head-unreadable',
        coverageRoot: association.coverageRoot,
        absPath: association.gitDir,
        detail: head.detail ?? head.reason,
      });
    }
    return {
      coverageRoot: association.coverageRoot,
      relation: association.relation,
      layout: association.layout,
      worktreeRoot: association.worktreeRoot,
      head,
      suggestedRef: head.kind === 'branch' ? head.ref : null,
      selectableRefs: selectableRefs(association),
    };
  });
  return {
    confirmable: blockers.every((blocker) => blocker.kind === 'detached'),
    associations,
    blockers,
  };
}

export function confirmBranchSelection(
  discovery: GitCoverageDiscovery,
  selections: readonly GitBranchSelection[],
  options: ConfirmBranchSelectionOptions = {},
): GitSelectionConfirmation {
  const problems: GitSelectionProblem[] = [];
  for (const blocker of proposeBranchSelection(discovery).blockers) {
    if (blocker.kind !== 'detached') problems.push({ kind: 'blocked', blocker });
  }

  const byRoot = new Map<string, GitCoverageAssociation>();
  for (const association of discovery.associations)
    byRoot.set(association.coverageRoot, association);

  const chosen = new Map<string, string>();
  for (const selection of selections) {
    const association = byRoot.get(selection.coverageRoot);
    if (association === undefined) {
      problems.push({ kind: 'unknown-coverage', coverageRoot: selection.coverageRoot });
      continue;
    }
    if (chosen.has(selection.coverageRoot)) {
      problems.push({ kind: 'duplicate-selection', coverageRoot: selection.coverageRoot });
      continue;
    }
    chosen.set(selection.coverageRoot, selection.branchRef);
    if (!isGitBranchRef(selection.branchRef)) {
      problems.push({ kind: 'invalid-ref', ...selection });
      continue;
    }
    if (!selectableRefs(association).includes(selection.branchRef)) {
      problems.push({ kind: 'ref-not-found', ...selection });
    }
  }
  for (const coverageRoot of byRoot.keys()) {
    if (!chosen.has(coverageRoot)) problems.push({ kind: 'missing-selection', coverageRoot });
  }
  if (problems.length > 0) return { kind: 'rejected', problems };

  const previous = options.previous ?? null;
  const newId = options.newAssociationId ?? randomUUID;
  const associations = discovery.associations.map((association): GitAssociationPolicy => {
    const branchRef = chosen.get(association.coverageRoot) ?? '';
    return gitAssociationPolicy(association, {
      branchRef,
      hasResolvedCommit: association.localBranches.includes(branchRef),
      previous,
      newId,
    });
  });
  return { kind: 'confirmed', policy: nextGitBindingPolicy(previous, associations) };
}

export interface GitAssociationLock {
  readonly branchRef: string;
  readonly hasResolvedCommit: boolean;
  readonly previous: GitBindingPolicy | null;
  readonly newId: () => string;
}

export function gitAssociationPolicy(
  association: GitCoverageAssociation,
  lock: GitAssociationLock,
): GitAssociationPolicy {
  const reused = lock.previous?.associations.find(
    (prior) =>
      prior.coverageRoot === association.coverageRoot &&
      sameRepositoryIdentity(prior.identity, association.identity),
  );
  return {
    id: reused?.id ?? lock.newId(),
    coverageRoot: association.coverageRoot,
    layout: association.layout,
    worktreeRoot: association.worktreeRoot,
    gitDir: association.gitDir,
    commonDir: association.commonDir,
    identity: association.identity,
    branchRef: lock.branchRef,
    hasResolvedCommit: lock.hasResolvedCommit,
  };
}

export function nextGitBindingPolicy(
  previous: GitBindingPolicy | null,
  associations: readonly GitAssociationPolicy[],
): GitBindingPolicy {
  return {
    version: GIT_BINDING_POLICY_VERSION,
    revision: (previous?.revision ?? 0) + 1,
    associations,
  };
}

export function evaluateGitEligibility(
  policy: GitBindingPolicy | null,
  discovery: GitCoverageDiscovery,
): GitEligibility {
  const reasons: GitHoldReason[] = discovery.issues.map(unverifiedFromIssue);
  for (const finding of discovery.submodules) {
    reasons.push({ kind: 'submodule-unsupported', finding });
  }
  if (!discovery.complete) return { kind: 'held', reasons, updatedPolicy: null };

  if (policy === null) {
    if (discovery.associations.length > 0) {
      reasons.push({ kind: 'selection-required', cause: 'no-policy', coverageRoot: null });
    }
    return reasons.length === 0
      ? { kind: 'eligible', updatedPolicy: null }
      : { kind: 'held', reasons, updatedPolicy: null };
  }

  const discovered = new Map<string, GitCoverageAssociation>();
  for (const association of discovery.associations) {
    discovered.set(association.coverageRoot, association);
  }
  const approved = new Set(policy.associations.map((association) => association.coverageRoot));
  for (const association of discovery.associations) {
    if (!approved.has(association.coverageRoot)) {
      reasons.push({
        kind: 'selection-required',
        cause: 'new-coverage',
        coverageRoot: association.coverageRoot,
      });
    }
  }

  let changed = false;
  const nextAssociations = policy.associations.map((approvedAssociation) => {
    const observed = observeApproved(
      approvedAssociation,
      discovered.get(approvedAssociation.coverageRoot),
      discovery.excludedDirectories,
    );
    if (observed.reason !== null) reasons.push(observed.reason);
    if (observed.next !== approvedAssociation) changed = true;
    return observed.next;
  });

  const updatedPolicy = changed ? { ...policy, associations: nextAssociations } : null;
  return reasons.length === 0
    ? { kind: 'eligible', updatedPolicy }
    : { kind: 'held', reasons, updatedPolicy };
}

interface ApprovedObservation {
  readonly reason: GitHoldReason | null;
  readonly next: GitAssociationPolicy;
}

function observeApproved(
  approved: GitAssociationPolicy,
  current: GitCoverageAssociation | undefined,
  excludedDirectories: readonly string[],
): ApprovedObservation {
  const { coverageRoot, branchRef } = approved;
  const hold = (reason: GitHoldReason): ApprovedObservation => ({ reason, next: approved });
  if (current === undefined) {
    return hold(
      isUnderExcluded(coverageRoot, excludedDirectories)
        ? { kind: 'selection-required', cause: 'removed-coverage', coverageRoot }
        : { kind: 'repository-unavailable', coverageRoot, expectedRef: branchRef },
    );
  }
  if (!sameRepositoryIdentity(approved.identity, current.identity)) {
    return hold({
      kind: 'selection-required',
      cause:
        approved.worktreeRoot === current.worktreeRoot
          ? 'replaced-coverage'
          : 'governing-repository-changed',
      coverageRoot,
    });
  }
  const { head } = current;
  if (head.kind === 'detached') {
    return hold({ kind: 'detached', coverageRoot, expectedRef: branchRef });
  }
  if (head.kind === 'unreadable') {
    return hold({
      kind: 'unverified',
      cause: 'head-unreadable',
      coverageRoot,
      absPath: current.gitDir,
      detail: head.detail ?? head.reason,
    });
  }
  if (head.ref !== branchRef) {
    return hold({
      kind: 'branch-mismatch',
      coverageRoot,
      expectedRef: branchRef,
      actualRef: head.ref,
    });
  }
  if (head.resolved) {
    return {
      reason: null,
      next: approved.hasResolvedCommit ? approved : { ...approved, hasResolvedCommit: true },
    };
  }
  if (approved.hasResolvedCommit) {
    return hold({ kind: 'established-ref-missing', coverageRoot, expectedRef: branchRef });
  }
  return { reason: null, next: approved };
}

export function parseGitBindingPolicy(value: unknown): GitBindingPolicy | null {
  if (!isRecord(value)) return null;
  if (value.version !== GIT_BINDING_POLICY_VERSION) return null;
  const { revision, associations } = value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (!Array.isArray(associations)) return null;
  const parsed: GitAssociationPolicy[] = [];
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const entry of associations) {
    const association = parseAssociation(entry);
    if (association === null) return null;
    if (ids.has(association.id) || roots.has(association.coverageRoot)) return null;
    ids.add(association.id);
    roots.add(association.coverageRoot);
    parsed.push(association);
  }
  return { version: GIT_BINDING_POLICY_VERSION, revision, associations: parsed };
}

function parseAssociation(value: unknown): GitAssociationPolicy | null {
  if (!isRecord(value)) return null;
  const { id, coverageRoot, layout, worktreeRoot, gitDir, commonDir, identity } = value;
  const { branchRef, hasResolvedCommit } = value;
  if (typeof id !== 'string' || id === '') return null;
  if (typeof coverageRoot !== 'string' || !isCoverageRoot(coverageRoot)) return null;
  if (layout !== 'main' && layout !== 'linked-worktree') return null;
  if (typeof worktreeRoot !== 'string' || worktreeRoot === '') return null;
  if (typeof gitDir !== 'string' || gitDir === '') return null;
  if (typeof commonDir !== 'string' || commonDir === '') return null;
  if (typeof branchRef !== 'string' || !isGitBranchRef(branchRef)) return null;
  if (typeof hasResolvedCommit !== 'boolean') return null;
  if (!isRecord(identity)) return null;
  const worktreeId = parseIdentity(identity.worktreeRoot);
  const gitDirId = parseIdentity(identity.gitDir);
  const commonDirId = parseIdentity(identity.commonDir);
  if (worktreeId === null || gitDirId === null || commonDirId === null) return null;
  return {
    id,
    coverageRoot,
    layout,
    worktreeRoot,
    gitDir,
    commonDir,
    identity: { worktreeRoot: worktreeId, gitDir: gitDirId, commonDir: commonDirId },
    branchRef,
    hasResolvedCommit,
  };
}

function parseIdentity(value: unknown): FsIdentity | null {
  if (!isRecord(value)) return null;
  const { dev, ino, birth } = value;
  if (typeof dev !== 'string' || !/^\d+$/.test(dev)) return null;
  if (typeof ino !== 'string' || !/^\d+$/.test(ino)) return null;
  if (birth === undefined) return { dev, ino };
  if (typeof birth !== 'string' || !/^\d+$/.test(birth)) return null;
  return { dev, ino, birth };
}

function isCoverageRoot(value: string): boolean {
  if (value === '') return true;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function coverageBlockers(discovery: GitCoverageDiscovery): GitSelectionBlocker[] {
  const blockers: GitSelectionBlocker[] = discovery.issues.map((issue) => ({
    kind: 'unverified',
    cause: issue.reason,
    coverageRoot: null,
    absPath: issue.absPath,
    detail: issue.detail,
  }));
  for (const finding of discovery.submodules) blockers.push({ kind: 'submodule', finding });
  return blockers;
}

function selectableRefs(association: GitCoverageAssociation): string[] {
  const { head } = association;
  return head.kind === 'branch' ? [head.ref] : [];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: git check-ref-format refuses control characters
const GIT_REF_FORBIDDEN = /[\x00-\x20\x7F~^:?*[\\]|\.\.|@\{/;

export function isGitBranchRef(ref: string): boolean {
  if (!ref.startsWith(BRANCH_REF_PREFIX)) return false;
  const name = ref.slice(BRANCH_REF_PREFIX.length);
  if (name === '' || name.startsWith('-') || name.endsWith('.')) return false;
  if (GIT_REF_FORBIDDEN.test(name)) return false;
  return name
    .split('/')
    .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

function sameRepositoryIdentity(a: GitRepositoryIdentity, b: GitRepositoryIdentity): boolean {
  return (
    sameFsIdentity(a.worktreeRoot, b.worktreeRoot) &&
    sameFsIdentity(a.gitDir, b.gitDir) &&
    sameFsIdentity(a.commonDir, b.commonDir)
  );
}

function isUnderExcluded(coverageRoot: string, excluded: readonly string[]): boolean {
  return excluded.some((dir) => coverageRoot === dir || coverageRoot.startsWith(`${dir}/`));
}

function unverifiedFromIssue(issue: GitCoverageIssue): GitHoldReason {
  return {
    kind: 'unverified',
    cause: issue.reason,
    coverageRoot: null,
    absPath: issue.absPath,
    detail: issue.detail,
  };
}
