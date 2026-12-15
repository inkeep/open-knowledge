import { randomUUID } from 'node:crypto';
import type { BranchRename } from '@inkeep/openknowledge-core/git-repository';
import type { GitCoverageAssociation, GitCoverageDiscovery } from './discovery.ts';
import {
  evaluateGitEligibility,
  type GitAssociationPolicy,
  type GitBindingPolicy,
  type GitHoldReason,
  gitAssociationPolicy,
  nextGitBindingPolicy,
  parseGitBindingPolicy,
} from './policy.ts';

export type BranchLockPendingKind = 'repository-missing' | 'ref-missing';

export interface BranchLockPending {
  readonly coverageRoot: string;
  readonly kind: BranchLockPendingKind;
  readonly since: number;
}

export interface BranchLockClock {
  readonly now: number;
  readonly settleMs: number;
}

export interface BranchLock {
  readonly policy: GitBindingPolicy | null;
  readonly logMarks: Readonly<Record<string, string>>;
  readonly paused: boolean;
  readonly pending: readonly BranchLockPending[];
}

export interface BranchLockObservation {
  readonly discovery: GitCoverageDiscovery;
  readonly busy: (coverageRoot: string) => readonly string[];
  readonly renamedTo: (
    coverageRoot: string,
    lockedRef: string,
    mark: string | undefined,
  ) => BranchRename;
  readonly logMark: (
    coverageRoot: string,
    ref: string,
    previous: string | undefined,
  ) => string | undefined;
}

export type BranchPauseReason =
  | {
      readonly kind: 'mismatch';
      readonly coverageRoot: string;
      readonly lockedRef: string;
      readonly checkedOutRef: string;
    }
  | { readonly kind: 'detached'; readonly coverageRoot: string; readonly lockedRef: string | null }
  | { readonly kind: 'ref-missing'; readonly coverageRoot: string; readonly lockedRef: string }
  | {
      readonly kind: 'repository-changed';
      readonly coverageRoot: string;
      readonly checkedOutRef: string | null;
    }
  | { readonly kind: 'git-removed'; readonly coverageRoot: string; readonly lockedRef: string }
  | {
      readonly kind: 'busy';
      readonly coverageRoot: string | null;
      readonly markers: readonly string[];
    }
  | { readonly kind: 'unreadable'; readonly coverageRoot: string | null; readonly cause: string }
  | { readonly kind: 'submodule'; readonly path: string };

export type BranchLockEvent =
  | { readonly kind: 'adopted'; readonly coverageRoot: string; readonly ref: string }
  | {
      readonly kind: 'followed';
      readonly coverageRoot: string;
      readonly from: string;
      readonly to: string;
    }
  | { readonly kind: 'dropped'; readonly coverageRoot: string };

export type BranchLockDecision =
  | {
      readonly kind: 'sync';
      readonly next: BranchLock;
      readonly events: readonly BranchLockEvent[];
    }
  | {
      readonly kind: 'settle';
      readonly next: BranchLock;
      readonly events: readonly BranchLockEvent[];
    }
  | {
      readonly kind: 'pause';
      readonly next: BranchLock;
      readonly reasons: readonly BranchPauseReason[];
      readonly events: readonly BranchLockEvent[];
    };

export type BranchLockSwitch =
  | { readonly kind: 'switched'; readonly next: BranchLock }
  | { readonly kind: 'refused'; readonly reasons: readonly BranchPauseReason[] };

export const NO_BRANCH_LOCK: BranchLock = {
  policy: null,
  logMarks: {},
  paused: false,
  pending: [],
};

class LockDraft {
  readonly reasons: BranchPauseReason[] = [];
  readonly events: BranchLockEvent[] = [];
  readonly pending: BranchLockPending[] = [];
  readonly #lock: BranchLock;
  readonly #base: GitBindingPolicy | null;
  readonly #locked: Map<string, GitAssociationPolicy>;
  readonly #discovered: ReadonlyMap<string, GitCoverageAssociation>;
  #changed: boolean;

  constructor(lock: BranchLock, base: GitBindingPolicy | null, discovery: GitCoverageDiscovery) {
    this.#lock = lock;
    this.#base = base;
    this.#changed = base !== lock.policy;
    this.#locked = new Map((base?.associations ?? []).map((a) => [a.coverageRoot, a]));
    this.#discovered = new Map(discovery.associations.map((a) => [a.coverageRoot, a]));
  }

  locked(coverageRoot: string): GitAssociationPolicy | undefined {
    return this.#locked.get(coverageRoot);
  }

  discovered(coverageRoot: string): GitCoverageAssociation | undefined {
    return this.#discovered.get(coverageRoot);
  }

  pendingSince(coverageRoot: string, kind: BranchLockPendingKind): number | undefined {
    return this.#lock.pending.find(
      (entry) => entry.coverageRoot === coverageRoot && entry.kind === kind,
    )?.since;
  }

  settledPending(
    coverageRoot: string,
    kind: BranchLockPendingKind,
    clock: BranchLockClock,
  ): boolean {
    const persisted = this.pendingSince(coverageRoot, kind);
    const since = persisted !== undefined && persisted <= clock.now ? persisted : undefined;
    this.pending.push({ coverageRoot, kind, since: since ?? clock.now });
    return since !== undefined && clock.now - since >= clock.settleMs;
  }

  adopt(coverageRoot: string): void {
    const association = this.#discovered.get(coverageRoot);
    if (association === undefined) return;
    const { head } = association;
    switch (head.kind) {
      case 'branch':
        this.#locked.set(
          coverageRoot,
          gitAssociationPolicy(association, {
            branchRef: head.ref,
            hasResolvedCommit: head.resolved,
            previous: this.#base,
            newId: randomUUID,
          }),
        );
        this.#changed = true;
        this.events.push({ kind: 'adopted', coverageRoot, ref: head.ref });
        return;
      case 'detached':
        this.reasons.push({ kind: 'detached', coverageRoot, lockedRef: null });
        return;
      case 'unreadable':
        this.reasons.push({ kind: 'unreadable', coverageRoot, cause: head.reason });
        return;
      default:
        assertNever(head);
    }
  }

  follow(locked: GitAssociationPolicy, to: string, hasResolvedCommit: boolean): void {
    this.#locked.set(locked.coverageRoot, { ...locked, branchRef: to, hasResolvedCommit });
    this.#changed = true;
    this.events.push({
      kind: 'followed',
      coverageRoot: locked.coverageRoot,
      from: locked.branchRef,
      to,
    });
  }

  drop(coverageRoot: string): void {
    const pending = this.pending.filter((entry) => entry.coverageRoot !== coverageRoot);
    this.pending.splice(0, this.pending.length, ...pending);
    if (!this.#locked.delete(coverageRoot)) return;
    this.#changed = true;
    this.events.push({ kind: 'dropped', coverageRoot });
  }

  policy(): GitBindingPolicy | null {
    if (!this.#changed) return this.#lock.policy;
    if (this.#locked.size === 0) return null;
    const associations = [...this.#locked.values()].sort((a, b) =>
      compareText(a.coverageRoot, b.coverageRoot),
    );
    return nextGitBindingPolicy(this.#lock.policy, associations);
  }
}

export function decideBranchLock(
  lock: BranchLock,
  observation: BranchLockObservation,
  clock: BranchLockClock,
): BranchLockDecision {
  const { discovery } = observation;
  const eligibility = evaluateGitEligibility(lock.policy, discovery);
  const draft = new LockDraft(lock, eligibility.updatedPolicy ?? lock.policy, discovery);
  switch (eligibility.kind) {
    case 'eligible':
      break;
    case 'held':
      for (const reason of eligibility.reasons) applyHold(draft, reason, lock, observation, clock);
      break;
    default:
      assertNever(eligibility);
  }
  for (const association of discovery.associations) {
    const markers = observation.busy(association.coverageRoot);
    if (markers.length > 0) {
      draft.reasons.push({ kind: 'busy', coverageRoot: association.coverageRoot, markers });
    }
  }

  const policy = draft.policy();
  const paused = draft.reasons.length > 0;
  const next: BranchLock = {
    policy,
    logMarks: nextLogMarks(lock, policy, observation),
    paused: paused || (draft.pending.length > 0 && lock.paused),
    pending: draft.pending,
  };
  if (paused) return { kind: 'pause', next, reasons: draft.reasons, events: draft.events };
  return { kind: draft.pending.length > 0 ? 'settle' : 'sync', next, events: draft.events };
}

function applyHold(
  draft: LockDraft,
  reason: GitHoldReason,
  lock: BranchLock,
  observation: BranchLockObservation,
  clock: BranchLockClock,
): void {
  switch (reason.kind) {
    case 'selection-required':
      applySelection(draft, reason, lock, observation);
      return;
    case 'branch-mismatch':
      applyMismatch(draft, reason, lock, observation);
      return;
    case 'detached':
      draft.reasons.push({
        kind: 'detached',
        coverageRoot: reason.coverageRoot,
        lockedRef: reason.expectedRef,
      });
      return;
    case 'unverified':
      draft.reasons.push({
        kind: 'unreadable',
        coverageRoot: reason.coverageRoot,
        cause: reason.cause,
      });
      return;
    case 'repository-unavailable': {
      const { coverageRoot, expectedRef } = reason;
      if (!draft.settledPending(coverageRoot, 'repository-missing', clock)) return;
      if (!lock.paused) {
        draft.drop(coverageRoot);
        return;
      }
      draft.reasons.push({ kind: 'git-removed', coverageRoot, lockedRef: expectedRef });
      return;
    }
    case 'established-ref-missing': {
      const { coverageRoot, expectedRef } = reason;
      if (draft.settledPending(coverageRoot, 'ref-missing', clock)) {
        draft.reasons.push({ kind: 'ref-missing', coverageRoot, lockedRef: expectedRef });
      }
      return;
    }
    case 'submodule-unsupported':
      draft.reasons.push({ kind: 'submodule', path: reason.finding.path });
      return;
    default:
      assertNever(reason);
  }
}

function applySelection(
  draft: LockDraft,
  reason: Extract<GitHoldReason, { readonly kind: 'selection-required' }>,
  lock: BranchLock,
  observation: BranchLockObservation,
): void {
  switch (reason.cause) {
    case 'no-policy':
      for (const association of observation.discovery.associations) {
        draft.adopt(association.coverageRoot);
      }
      return;
    case 'new-coverage':
      draft.adopt(reason.coverageRoot);
      return;
    case 'replaced-coverage':
    case 'governing-repository-changed': {
      if (!lock.paused) {
        draft.adopt(reason.coverageRoot);
        return;
      }
      const head = draft.discovered(reason.coverageRoot)?.head;
      draft.reasons.push({
        kind: 'repository-changed',
        coverageRoot: reason.coverageRoot,
        checkedOutRef: head?.kind === 'branch' ? head.ref : null,
      });
      return;
    }
    case 'removed-coverage':
      draft.drop(reason.coverageRoot);
      return;
    default:
      assertNever(reason);
  }
}

function applyMismatch(
  draft: LockDraft,
  reason: Extract<GitHoldReason, { readonly kind: 'branch-mismatch' }>,
  lock: BranchLock,
  observation: BranchLockObservation,
): void {
  const { coverageRoot, expectedRef, actualRef } = reason;
  const locked = draft.locked(coverageRoot);
  const head = draft.discovered(coverageRoot)?.head;
  if (locked !== undefined && head?.kind === 'branch') {
    if (!locked.hasResolvedCommit && !head.resolved) {
      draft.follow(locked, actualRef, false);
      return;
    }
    const rename = observation.renamedTo(coverageRoot, expectedRef, lock.logMarks[coverageRoot]);
    if (rename.kind === 'unknown') {
      draft.reasons.push({ kind: 'unreadable', coverageRoot, cause: rename.cause });
      return;
    }
    if (rename.kind === 'renamed' && rename.ref === actualRef) {
      draft.follow(locked, actualRef, head.resolved);
      return;
    }
  }
  draft.reasons.push({
    kind: 'mismatch',
    coverageRoot,
    lockedRef: expectedRef,
    checkedOutRef: actualRef,
  });
}

function nextLogMarks(
  lock: BranchLock,
  policy: GitBindingPolicy | null,
  observation: BranchLockObservation,
): Record<string, string> {
  const marks: Record<string, string> = {};
  for (const { coverageRoot, branchRef } of policy?.associations ?? []) {
    const before = lock.policy?.associations.find((a) => a.coverageRoot === coverageRoot);
    const previous = before?.branchRef === branchRef ? lock.logMarks[coverageRoot] : undefined;
    const mark = observation.logMark(coverageRoot, branchRef, previous) ?? previous;
    if (mark !== undefined) marks[coverageRoot] = mark;
  }
  return marks;
}

export function switchBranchLock(
  lock: BranchLock,
  observation: BranchLockObservation,
): BranchLockSwitch {
  const { discovery } = observation;
  const reasons: BranchPauseReason[] = discovery.issues.map((issue) => ({
    kind: 'unreadable',
    coverageRoot: null,
    cause: issue.reason,
  }));
  if (!discovery.complete && reasons.length === 0) {
    reasons.push({ kind: 'unreadable', coverageRoot: null, cause: 'discovery-incomplete' });
  }
  for (const finding of discovery.submodules)
    reasons.push({ kind: 'submodule', path: finding.path });

  const associations: GitAssociationPolicy[] = [];
  for (const association of discovery.associations) {
    const { coverageRoot, head } = association;
    const markers = observation.busy(coverageRoot);
    if (markers.length > 0) reasons.push({ kind: 'busy', coverageRoot, markers });
    switch (head.kind) {
      case 'branch':
        associations.push(
          gitAssociationPolicy(association, {
            branchRef: head.ref,
            hasResolvedCommit: head.resolved,
            previous: lock.policy,
            newId: randomUUID,
          }),
        );
        break;
      case 'detached': {
        const locked = lock.policy?.associations.find((a) => a.coverageRoot === coverageRoot);
        reasons.push({ kind: 'detached', coverageRoot, lockedRef: locked?.branchRef ?? null });
        break;
      }
      case 'unreadable':
        reasons.push({ kind: 'unreadable', coverageRoot, cause: head.reason });
        break;
      default:
        return assertNever(head);
    }
  }
  if (reasons.length > 0) return { kind: 'refused', reasons };

  const policy = associations.length === 0 ? null : nextGitBindingPolicy(lock.policy, associations);
  const logMarks = nextLogMarks(lock, policy, observation);
  return { kind: 'switched', next: { policy, logMarks, paused: false, pending: [] } };
}

export function parseBranchLock(value: unknown): BranchLock | null {
  if (!isRecord(value)) return null;
  const { policy, logMarks, paused, pending } = value;
  const parsedPolicy = policy === null ? null : parseGitBindingPolicy(policy);
  if (policy !== null && parsedPolicy === null) return null;
  if (typeof paused !== 'boolean') return null;
  if (!isRecord(logMarks)) return null;
  const marks: Record<string, string> = {};
  for (const [root, mark] of Object.entries(logMarks)) {
    if (typeof mark !== 'string' || mark === '') return null;
    marks[root] = mark;
  }
  if (!Array.isArray(pending)) return null;
  const entries: BranchLockPending[] = [];
  for (const entry of pending) {
    if (!isRecord(entry)) return null;
    const { coverageRoot, kind, since } = entry;
    if (typeof coverageRoot !== 'string') return null;
    if (kind !== 'repository-missing' && kind !== 'ref-missing') return null;
    if (typeof since !== 'number' || !Number.isFinite(since)) return null;
    entries.push({ coverageRoot, kind, since });
  }
  return { policy: parsedPolicy, logMarks: marks, paused, pending: entries };
}

function assertNever(value: never): never {
  throw new TypeError(`unhandled branch lock case: ${JSON.stringify(value)}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
