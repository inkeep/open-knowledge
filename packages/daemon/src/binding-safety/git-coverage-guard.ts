import { createHash } from 'node:crypto';
import { join, posix } from 'node:path';
import {
  GIT_OPERATION_MARKERS,
  isUnreadableGitMarker,
} from '@inkeep/openknowledge-core/git-repository';
import { encodeFsIdentity, probeFsIdentity } from '../fs-identity.ts';
import {
  type BranchLock,
  type BranchLockDecision,
  type BranchLockObservation,
  type BranchPauseReason,
  decideBranchLock,
  NO_BRANCH_LOCK,
  switchBranchLock,
} from '../git-coverage/branch-lock.ts';
import {
  type DiscoverGitCoverageOptions,
  discoverGitCoverage,
  type GitCoverageDiscovery,
  type GitCoverageIssue,
  type GitHeadState,
  type GitSubmoduleFinding,
} from '../git-coverage/discovery.ts';
import { observeGitCoverageFromFiles } from '../git-coverage/file-discovery.ts';
import {
  confirmBranchSelection,
  type GitBindingPolicy,
  type GitBranchProposal,
  type GitBranchSelection,
  type GitSelectionBlocker,
  type GitSelectionProblem,
  proposeBranchSelection,
} from '../git-coverage/policy.ts';
import { gitWatchTargets } from '../git-coverage/watch-targets.ts';
import type { DaemonLogger } from '../logger.ts';
import type { BindingSafetyGate } from './binding-safety-gate.ts';
import type { BranchLockStore, StoredBranchLock } from './branch-lock-store.ts';
import { GitMetadataWatch, type GitWatchFailure } from './git-metadata-watch.ts';
import {
  ROOT_HOLD_KINDS,
  type SafetyHold,
  type SafetyHoldDetail,
  type SafetyHoldKind,
  type SafetyStatus,
} from './safety-model.ts';

export interface GitCoverageOptions {
  readonly git?: DiscoverGitCoverageOptions['git'];
  readonly limits?: DiscoverGitCoverageOptions['limits'];
  readonly settleMs?: number;
  readonly busySettleMs?: number;
  readonly pollMs?: number;
  readonly heldRecheckMs?: number;
}

interface GitCoverageGuardConfig {
  readonly gate: BindingSafetyGate;
  readonly store: BranchLockStore;
  readonly exclusion: () => ((relDir: string) => boolean) | null;
  readonly logger: DaemonLogger;
  readonly options?: GitCoverageOptions;
}

type GitEligibilityState =
  | 'eligible'
  | 'selection-required'
  | 'branch-mismatch'
  | 'detached'
  | 'established-ref-missing'
  | 'repository-unavailable'
  | 'unverified'
  | 'submodule-unsupported';

export interface GitAssociationEligibility {
  readonly coverageRoot: string | null;
  readonly state: GitEligibilityState;
  readonly expectedRef: string | null;
  readonly actualRef: string | null;
  readonly cause: string | null;
  readonly path: string | null;
}

interface GitPolicyView {
  readonly revision: number;
  readonly associations: readonly {
    readonly id: string;
    readonly coverageRoot: string;
    readonly layout: GitBindingPolicy['associations'][number]['layout'];
    readonly worktreeRoot: string;
    readonly branchRef: string;
    readonly hasResolvedCommit: boolean;
  }[];
}

interface GitDiscoveryView {
  readonly rootPath: string;
  readonly complete: boolean;
  readonly issues: readonly GitCoverageIssue[];
  readonly associations: readonly {
    readonly coverageRoot: string;
    readonly relation: GitCoverageDiscovery['associations'][number]['relation'];
    readonly layout: GitCoverageDiscovery['associations'][number]['layout'];
    readonly worktreeRoot: string;
    readonly head: GitHeadState;
    readonly localBranches: readonly string[];
  }[];
  readonly submodules: readonly GitSubmoduleFinding[];
  readonly excludedDirectories: readonly string[];
}

type GitEligibilityView =
  | { readonly kind: 'eligible'; readonly associations: readonly GitAssociationEligibility[] }
  | {
      readonly kind: 'held';
      readonly reasons: readonly BranchPauseReason[];
      readonly associations: readonly GitAssociationEligibility[];
    }
  | { readonly kind: 'unknown'; readonly cause: 'policy-unreadable' };

export interface GitCoverageReport {
  readonly coverageRevision: string;
  readonly policyRevision: number;
  readonly policyState: 'none' | 'confirmed' | 'unreadable';
  readonly policy: GitPolicyView | null;
  readonly discovery: GitDiscoveryView;
  readonly proposal: GitBranchProposal;
  readonly eligibility: GitEligibilityView;
}

type GitCoverageRefusalReason = 'stopping' | 'root-unavailable';

export type GitCoverageResult =
  | { readonly ok: true; readonly status: SafetyStatus; readonly report: GitCoverageReport }
  | {
      readonly ok: false;
      readonly reason: GitCoverageRefusalReason;
      readonly message: string;
      readonly status: SafetyStatus;
    };

export interface ConfirmGitCoverageRequest {
  readonly bindingId: string;
  readonly generation: number;
  readonly coverageRevision: string;
  readonly selections: readonly GitBranchSelection[];
}

export type ConfirmGitCoverageRefusalReason =
  | GitCoverageRefusalReason
  | 'wrong-binding'
  | 'stale'
  | 'coverage-changed'
  | 'selection-rejected'
  | 'persist-failed';

export type ConfirmGitCoverageResult =
  | {
      readonly ok: true;
      readonly status: SafetyStatus;
      readonly policyRevision: number;
      readonly eligibility: GitEligibilityView;
    }
  | {
      readonly ok: false;
      readonly reason: ConfirmGitCoverageRefusalReason;
      readonly message: string;
      readonly status: SafetyStatus;
      readonly problems?: readonly GitSelectionProblem[];
      readonly coverageRevision?: string;
    };

const GIT_HOLD_KINDS: readonly SafetyHoldKind[] = [
  'branch-selection-required',
  'branch-mismatch',
  'git-unverified',
  'submodule-unsupported',
];

const GIT_COVERAGE_HOLD_SOURCE = 'git-coverage';

interface GuardRefusal<R extends ConfirmGitCoverageRefusalReason> {
  readonly ok: false;
  readonly reason: R;
  readonly message: string;
  readonly status: SafetyStatus;
}

const DEFAULT_BUSY_SETTLE_MS = 750;
const SETTLING_CAUSE = 'git-settling';
const PLAIN_FOLDER_TOLERATED_ISSUES: ReadonlySet<GitCoverageIssue['reason']> = new Set([
  'directory-unreadable',
  'changed-during-scan',
]);
const DEFAULT_HELD_RECHECK_MS = 30_000;
const DEFAULT_SETTLE_MS = 200;
const DEFAULT_POLL_MS = 1_000;
const MAX_REMEMBERED_GIT_ENTRIES = 512;

const HOLD_FOR_STATE: Readonly<Record<Exclude<GitEligibilityState, 'eligible'>, SafetyHoldKind>> = {
  'selection-required': 'branch-selection-required',
  'branch-mismatch': 'branch-mismatch',
  detached: 'branch-mismatch',
  'established-ref-missing': 'branch-mismatch',
  'repository-unavailable': 'branch-mismatch',
  unverified: 'git-unverified',
  'submodule-unsupported': 'submodule-unsupported',
};

function isOwned(hold: SafetyHold | undefined): boolean {
  return hold?.detail.source === GIT_COVERAGE_HOLD_SOURCE;
}

function headKey(head: GitHeadState): string {
  switch (head.kind) {
    case 'branch':
      return `branch:${head.ref}:${head.resolved ? 'resolved' : 'unborn'}`;
    case 'detached':
      return 'detached';
    case 'unreadable':
      return `unreadable:${head.reason}`;
  }
}

function discoveryFingerprint(discovery: GitCoverageDiscovery): string {
  const canonical = {
    rootPath: discovery.rootPath,
    complete: discovery.complete,
    issues: discovery.issues.map((issue) => [issue.reason, issue.absPath, issue.detail]),
    associations: discovery.associations.map((association) => [
      association.coverageRoot,
      association.relation,
      association.layout,
      association.worktreeRoot,
      association.gitDir,
      association.commonDir,
      encodeFsIdentity(association.identity.worktreeRoot),
      encodeFsIdentity(association.identity.gitDir),
      encodeFsIdentity(association.identity.commonDir),
      association.refStorage,
      headKey(association.head),
      association.localBranches,
    ]),
    submodules: discovery.submodules.map((finding) => [
      finding.path,
      finding.containsRoot,
      finding.parentWorktreeRoot,
      finding.parentGitDir,
      finding.pathInParent,
      finding.state,
      finding.indexGitlink,
      finding.treeGitlink,
      finding.declared,
    ]),
    excludedDirectories: discovery.excludedDirectories,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function currentRef(discovery: GitCoverageDiscovery, coverageRoot: string): string | null {
  const head = discovery.associations.find(
    (association) => association.coverageRoot === coverageRoot,
  )?.head;
  return head?.kind === 'branch' ? head.ref : null;
}

function issuePath(discovery: GitCoverageDiscovery, cause: string): string | null {
  return discovery.issues.find((issue) => issue.reason === cause)?.absPath ?? null;
}

type BusyReason = Extract<BranchPauseReason, { readonly kind: 'busy' }>;

function readsUnreadableGit(reason: BusyReason): boolean {
  return reason.markers.some(isUnreadableGitMarker);
}

function gitDirOf(reason: BusyReason, discovery: GitCoverageDiscovery): string | null {
  return (
    discovery.associations.find((association) => association.coverageRoot === reason.coverageRoot)
      ?.gitDir ?? null
  );
}

function busyPath(reason: BusyReason, discovery: GitCoverageDiscovery): string | null {
  const gitDir = gitDirOf(reason, discovery);
  if (readsUnreadableGit(reason)) return gitDir;
  const marker = reason.markers[0] ?? null;
  if (marker === null) return null;
  return gitDir === null ? marker : join(gitDir, marker);
}

function rowFor(
  reason: BranchPauseReason,
  discovery: GitCoverageDiscovery,
): GitAssociationEligibility {
  switch (reason.kind) {
    case 'mismatch':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'branch-mismatch',
        expectedRef: reason.lockedRef,
        actualRef: reason.checkedOutRef,
        cause: null,
        path: null,
      };
    case 'detached':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'detached',
        expectedRef: reason.lockedRef,
        actualRef: null,
        cause: null,
        path: null,
      };
    case 'ref-missing':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'established-ref-missing',
        expectedRef: reason.lockedRef,
        actualRef: null,
        cause: null,
        path: null,
      };
    case 'git-removed':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'repository-unavailable',
        expectedRef: reason.lockedRef,
        actualRef: null,
        cause: null,
        path: null,
      };
    case 'repository-changed':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'selection-required',
        expectedRef: null,
        actualRef: reason.checkedOutRef,
        cause: 'governing-repository-changed',
        path: null,
      };
    case 'busy':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'unverified',
        expectedRef: null,
        actualRef: null,
        cause: readsUnreadableGit(reason) ? 'head-unreadable' : 'operation-in-progress',
        path: busyPath(reason, discovery),
      };
    case 'unreadable':
      return {
        coverageRoot: reason.coverageRoot,
        state: 'unverified',
        expectedRef: null,
        actualRef: null,
        cause: reason.cause,
        path: issuePath(discovery, reason.cause),
      };
    case 'submodule':
      return {
        coverageRoot: reason.path,
        state: 'submodule-unsupported',
        expectedRef: null,
        actualRef: null,
        cause: discovery.submodules.find((finding) => finding.path === reason.path)?.state ?? null,
        path: null,
      };
  }
}

function settlingRow(coverageRoot: string): GitAssociationEligibility {
  return {
    coverageRoot,
    state: 'unverified',
    expectedRef: null,
    actualRef: null,
    cause: SETTLING_CAUSE,
    path: null,
  };
}

function compareRows(a: GitAssociationEligibility, b: GitAssociationEligibility): number {
  const left = a.coverageRoot ?? '';
  const right = b.coverageRoot ?? '';
  if (left !== right) return left < right ? -1 : 1;
  return a.state < b.state ? -1 : a.state > b.state ? 1 : 0;
}

function watchFailureRow(failure: GitWatchFailure): GitAssociationEligibility {
  return {
    coverageRoot: null,
    state: 'unverified',
    expectedRef: null,
    actualRef: null,
    cause: failure.cause,
    path: failure.path,
  };
}

function eligibilityRows(
  policy: GitBindingPolicy | null,
  discovery: GitCoverageDiscovery,
  reasons: readonly BranchPauseReason[],
  extra: readonly GitAssociationEligibility[],
): GitAssociationEligibility[] {
  const rows = [...reasons.map((reason) => rowFor(reason, discovery)), ...extra];
  const explained = new Set(rows.map((row) => row.coverageRoot));
  for (const approved of policy?.associations ?? []) {
    if (explained.has(approved.coverageRoot)) continue;
    rows.push({
      coverageRoot: approved.coverageRoot,
      state: 'eligible',
      expectedRef: approved.branchRef,
      actualRef: currentRef(discovery, approved.coverageRoot),
      cause: null,
      path: null,
    });
  }
  return rows.sort(compareRows);
}

function policyView(policy: GitBindingPolicy): GitPolicyView {
  return {
    revision: policy.revision,
    associations: policy.associations.map((association) => ({
      id: association.id,
      coverageRoot: association.coverageRoot,
      layout: association.layout,
      worktreeRoot: association.worktreeRoot,
      branchRef: association.branchRef,
      hasResolvedCommit: association.hasResolvedCommit,
    })),
  };
}

function discoveryView(discovery: GitCoverageDiscovery): GitDiscoveryView {
  return {
    rootPath: discovery.rootPath,
    complete: discovery.complete,
    issues: discovery.issues,
    associations: discovery.associations.map((association) => ({
      coverageRoot: association.coverageRoot,
      relation: association.relation,
      layout: association.layout,
      worktreeRoot: association.worktreeRoot,
      head: association.head,
      localBranches: association.localBranches,
    })),
    submodules: discovery.submodules,
    excludedDirectories: discovery.excludedDirectories,
  };
}

function gitEntryDirs(discovery: GitCoverageDiscovery): string[] {
  const dirs = new Set<string>();
  for (const association of discovery.associations) {
    if (association.relation !== 'enclosing') dirs.add(association.coverageRoot);
  }
  for (const finding of discovery.submodules) {
    if (!finding.containsRoot) dirs.add(finding.path);
  }
  return [...dirs];
}

function entryState(absPath: string): string {
  const probe = probeFsIdentity(absPath);
  switch (probe.kind) {
    case 'absent':
      return 'absent';
    case 'unreadable':
      return `unreadable:${probe.code}`;
    case 'present':
      return encodeFsIdentity(probe.identity);
  }
}

export function plainFolderView(discovery: GitCoverageDiscovery): GitCoverageDiscovery {
  if (discovery.associations.length > 0 || discovery.submodules.length > 0) return discovery;
  const issues = discovery.issues.filter(
    (issue) => !PLAIN_FOLDER_TOLERATED_ISSUES.has(issue.reason),
  );
  if (issues.length === discovery.issues.length) return discovery;
  return { ...discovery, issues, complete: issues.length === 0 };
}

function unverifiedDiscovery(rootPath: string, detail: string): GitCoverageDiscovery {
  return {
    rootPath,
    complete: false,
    issues: [{ reason: 'directory-unreadable', absPath: rootPath, detail }],
    associations: [],
    submodules: [],
    excludedDirectories: [],
  };
}

type GuardRecord =
  | { readonly kind: 'lock'; readonly lock: BranchLock; readonly revision: number }
  | {
      readonly kind: 'unreadable';
      readonly revision: number;
      readonly cause: Extract<StoredBranchLock, { readonly kind: 'unreadable' }>['cause'];
    };

const NO_RECORD: GuardRecord = { kind: 'lock', lock: NO_BRANCH_LOCK, revision: 0 };

function isUntouched(lock: BranchLock): boolean {
  return lock.policy === null && !lock.paused && lock.pending.length === 0;
}

function blockerFor(
  reason: BranchPauseReason,
  discovery: GitCoverageDiscovery,
): GitSelectionBlocker | null {
  switch (reason.kind) {
    case 'detached':
      return { kind: 'detached', coverageRoot: reason.coverageRoot };
    case 'submodule': {
      const finding = discovery.submodules.find((found) => found.path === reason.path);
      return finding === undefined ? null : { kind: 'submodule', finding };
    }
    case 'busy':
      return {
        kind: 'unverified',
        cause: readsUnreadableGit(reason) ? 'head-unreadable' : 'operation-in-progress',
        coverageRoot: reason.coverageRoot,
        absPath: busyPath(reason, discovery),
        detail: reason.markers.join(', '),
      };
    case 'unreadable':
      return {
        kind: 'unverified',
        cause: 'head-unreadable',
        coverageRoot: reason.coverageRoot,
        absPath: null,
        detail: reason.cause,
      };
    default:
      return null;
  }
}

function switchRefusalMessage(reasons: readonly BranchPauseReason[]): string {
  if (reasons.some((reason) => reason.kind === 'busy' && !readsUnreadableGit(reason)))
    return 'a Git operation is in progress in this folder; finish or abort it, then switch';
  if (reasons.some((reason) => reason.kind === 'detached'))
    return 'a repository in this folder is on a detached HEAD; check out a branch, then switch';
  if (reasons.some((reason) => reason.kind === 'submodule'))
    return 'this folder contains a Git submodule, which folder sync does not support';
  return 'the Git repositories in this folder could not be read; folder sync cannot switch yet';
}

export class GitCoverageGuard {
  readonly #gate: BindingSafetyGate;
  readonly #store: BranchLockStore;
  readonly #exclusion: () => ((relDir: string) => boolean) | null;
  readonly #log: DaemonLogger;
  readonly #options: GitCoverageOptions;
  readonly #settleMs: number;
  readonly #busySettleMs: number;
  readonly #watch: GitMetadataWatch;
  readonly #abort = new AbortController();
  readonly #gitEntries = new Map<string, string>();
  readonly #notedEntries = new Set<string>();
  #record: GuardRecord = NO_RECORD;
  #stored: string = JSON.stringify(NO_BRANCH_LOCK);
  #stable: { readonly fingerprint: string; readonly discovery: GitCoverageDiscovery } | null = null;
  #signalSeq = 0;
  #dirty = true;
  #run: Promise<void> | null = null;
  #parkedForRoot = false;
  #debounceNext = true;
  #stopped = false;
  #unsubscribe: (() => void) | null = null;
  #busySince: number | null = null;
  #busyHeld = false;
  #warnedBusy: string | null = null;
  #signalWaiters: (() => void)[] = [];
  #verdictWaiters: (() => void)[] = [];
  #awaitingSignal = false;
  #heldRecheck: ReturnType<typeof setTimeout> | null = null;
  #timers = new Set<{ readonly timer: ReturnType<typeof setTimeout>; readonly done: () => void }>();

  constructor(config: GitCoverageGuardConfig) {
    this.#gate = config.gate;
    this.#store = config.store;
    this.#exclusion = config.exclusion;
    this.#log = config.logger;
    this.#options = config.options ?? {};
    this.#settleMs = this.#options.settleMs ?? DEFAULT_SETTLE_MS;
    this.#busySettleMs = this.#options.busySettleMs ?? DEFAULT_BUSY_SETTLE_MS;
    this.#watch = new GitMetadataWatch({
      pollMs: this.#options.pollMs ?? DEFAULT_POLL_MS,
      onSignal: (cause) => this.signal(cause),
      onFailure: (failure) => {
        this.#log.warn(
          { cause: failure.cause, detail: failure.detail },
          'a Git metadata watch failed; folder sync waits until Git coverage is verified again',
        );
        this.signal('watch-failed');
      },
    });
  }

  get policyRevision(): number {
    return this.#record.revision;
  }

  get #lock(): BranchLock | null {
    return this.#record.kind === 'lock' ? this.#record.lock : null;
  }

  async start(): Promise<void> {
    this.#loadLock();
    this.#unsubscribe = this.#gate.onChange((status, previous) =>
      this.#onGateChange(status, previous),
    );
    this.#gate.beginRecheck('git-startup');
    this.#armWatch(null);
    this.#debounceNext = false;
    const verdict = this.#nextVerdict();
    await Promise.race([verdict, this.#schedule()]);
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#abort.abort();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#watch.close();
    for (const pending of this.#timers) {
      clearTimeout(pending.timer);
      pending.done();
    }
    this.#timers.clear();
    this.#clearHeldRecheck();
    this.#wakeSignalWaiters();
    this.#reachVerdict();
  }

  #clearHeldRecheck(): void {
    if (this.#heldRecheck === null) return;
    clearTimeout(this.#heldRecheck);
    this.#heldRecheck = null;
  }

  #armHeldRecheck(): void {
    this.#clearHeldRecheck();
    const ownsHold =
      this.#gate.status.holds.some((hold) => GIT_HOLD_KINDS.includes(hold.kind) && isOwned(hold)) ||
      this.#gate
        .causes('state-repair-needed')
        .some((repair) => isOwned(repair) && repair.detail.cause === 'git-policy-not-persisted');
    if (!ownsHold || this.#stopped) return;
    this.#heldRecheck = setTimeout(() => {
      this.#heldRecheck = null;
      this.signal('held-recheck');
    }, this.#options.heldRecheckMs ?? DEFAULT_HELD_RECHECK_MS);
    this.#heldRecheck.unref?.();
  }

  signal(cause: string): void {
    if (this.#stopped) return;
    this.#signalSeq += 1;
    this.#dirty = true;
    this.#gate.beginRecheck(`git:${cause}`);
    this.#wakeSignalWaiters();
    void this.#schedule();
  }

  #wakeSignalWaiters(): void {
    const waiters = this.#signalWaiters;
    this.#signalWaiters = [];
    for (const wake of waiters) wake();
  }

  #nextSignal(): Promise<void> {
    return new Promise((resolve) => {
      this.#signalWaiters.push(resolve);
    });
  }

  #nextVerdict(): Promise<void> {
    return new Promise((resolve) => {
      this.#verdictWaiters.push(resolve);
    });
  }

  #reachVerdict(): void {
    const waiters = this.#verdictWaiters;
    this.#verdictWaiters = [];
    for (const resolve of waiters) resolve();
  }

  #extraRows(): GitAssociationEligibility[] {
    const failure = this.#watch.failure;
    return failure === null ? [] : [watchFailureRow(failure)];
  }

  noteGitEntry(relPath: string): void {
    if (this.#stopped) return;
    const parent = posix.dirname(relPath);
    const dir = parent === '.' ? '' : parent;
    const observed = entryState(join(this.#gate.rootPath, relPath));
    if (this.#gitEntries.get(dir) === observed) return;
    if (this.#notedEntries.size < MAX_REMEMBERED_GIT_ENTRIES) this.#notedEntries.add(dir);
    this.signal('git-entry');
  }

  async settled(): Promise<void> {
    while (
      !this.#stopped &&
      !this.#parkedForRoot &&
      !this.#awaitingSignal &&
      (this.#run !== null || this.#dirty)
    ) {
      const verdict = this.#nextVerdict();
      await Promise.race([verdict, this.#schedule()]);
    }
  }

  async revalidate(): Promise<boolean> {
    if (this.#stopped) return false;
    if (this.#run !== null || this.#dirty) {
      await this.settled();
      return this.#gate.isOpen();
    }
    const discovery = await this.#discover();
    if (this.#stopped) return false;
    if (
      discovery !== null &&
      this.#stable !== null &&
      discoveryFingerprint(discovery) === this.#stable.fingerprint &&
      this.#watch.failure === null
    )
      return this.#gate.isOpen();
    this.signal('reconcile');
    await this.settled();
    return this.#gate.isOpen();
  }

  async report(): Promise<GitCoverageResult> {
    if (this.#stopped) return this.#refuse('stopping', 'folder sync is stopping');
    const discovery = await this.#discover();
    if (this.#stopped) return this.#refuse('stopping', 'folder sync is stopping');
    if (discovery === null)
      return this.#refuse('root-unavailable', 'the bound folder is missing or replaced');
    const policy = this.#lock?.policy ?? null;
    return {
      ok: true,
      status: this.#gate.status,
      report: {
        coverageRevision: discoveryFingerprint(discovery),
        policyRevision: this.policyRevision,
        policyState:
          this.#record.kind === 'unreadable'
            ? 'unreadable'
            : policy === null
              ? 'none'
              : 'confirmed',
        policy: policy === null ? null : policyView(policy),
        discovery: discoveryView(discovery),
        proposal: proposeBranchSelection(discovery),
        eligibility: this.#eligibilityView(discovery),
      },
    };
  }

  async confirm(request: ConfirmGitCoverageRequest): Promise<ConfirmGitCoverageResult> {
    if (this.#stopped) return this.#refuse('stopping', 'folder sync is stopping');
    if (this.#gate.bindingId === null || request.bindingId !== this.#gate.bindingId)
      return this.#refuse('wrong-binding', 'the command names a different folder binding');
    if (request.generation !== this.#gate.generation)
      return this.#refuse(
        'stale',
        'the folder sync state changed since it was shown; review it again',
      );
    const discovery = await this.#discover();
    if (this.#stopped) return this.#refuse('stopping', 'folder sync is stopping');
    if (discovery === null)
      return this.#refuse('root-unavailable', 'the bound folder is missing or replaced');
    const fingerprint = discoveryFingerprint(discovery);
    if (fingerprint !== request.coverageRevision)
      return {
        ...this.#refuse(
          'coverage-changed',
          'the Git repositories in this folder changed since they were shown; review them again',
        ),
        coverageRevision: fingerprint,
      };
    const confirmation = confirmBranchSelection(discovery, request.selections);
    if (confirmation.kind === 'rejected')
      return {
        ...this.#refuse('selection-rejected', 'the branch selection cannot be confirmed'),
        problems: confirmation.problems,
      };
    const previous = this.#lock ?? NO_BRANCH_LOCK;
    const result = switchBranchLock(previous, this.#observe(previous, discovery));
    if (result.kind === 'refused')
      return {
        ...this.#refuse('selection-rejected', switchRefusalMessage(result.reasons)),
        problems: result.reasons.flatMap((reason) => {
          const blocker = blockerFor(reason, discovery);
          return blocker === null ? [] : [{ kind: 'blocked', blocker } as const];
        }),
      };
    try {
      const revision = this.#store.save(result.next, { newRevision: true });
      this.#record = { kind: 'lock', lock: result.next, revision };
      this.#stored = JSON.stringify(result.next);
    } catch (error) {
      this.#log.error(
        { err: error },
        'the switch to the checked-out branch could not be recorded; folder sync stays paused',
      );
      return this.#refuse('persist-failed', 'the branch selection could not be recorded');
    }
    this.#log.info(
      {
        policyRevision: this.#record.revision,
        associations: result.next.policy?.associations.length ?? 0,
      },
      'folder sync switched to the checked-out Git branch',
    );
    this.#clearOwnedRepair('git-policy-unreadable');
    this.#clearOwnedRepair('git-policy-not-persisted');
    this.signal('confirmed');
    this.#gate.deferUntilRelease();
    await this.settled();
    const latest = this.#stable?.discovery ?? discovery;
    return {
      ok: true,
      status: this.#gate.status,
      policyRevision: this.#record.revision,
      eligibility: this.#eligibilityView(latest),
    };
  }

  #refuse<R extends ConfirmGitCoverageRefusalReason>(reason: R, message: string): GuardRefusal<R> {
    return { ok: false, reason, message, status: this.#gate.status };
  }

  #clearOwnedRepair(cause: string): void {
    for (const repair of this.#gate.causes('state-repair-needed'))
      if (isOwned(repair) && repair.detail.cause === cause)
        this.#gate.clearCause('state-repair-needed', repair.detail);
  }

  #loadLock(): void {
    let stored: StoredBranchLock;
    try {
      stored = this.#store.read();
    } catch (error) {
      this.#log.error({ err: error }, 'the Git coverage policy could not be read');
      stored = { kind: 'unreadable', revision: 0, cause: 'read-failed' };
    }
    this.#record = stored.kind === 'none' ? NO_RECORD : stored;
    if (this.#record.kind === 'lock') this.#stored = JSON.stringify(this.#record.lock);
    if (this.#record.kind !== 'unreadable') return;
    this.#log.error(
      { cause: this.#record.cause },
      'the Git coverage policy is unreadable; folder sync stays paused until it is repaired',
    );
    this.#gate.raise('state-repair-needed', {
      source: GIT_COVERAGE_HOLD_SOURCE,
      cause: 'git-policy-unreadable',
      reason: this.#record.cause,
    });
  }

  #onGateChange(status: SafetyStatus, previous: SafetyStatus): void {
    const rootBefore = previous.holds.some((hold) => ROOT_HOLD_KINDS.has(hold.kind));
    const rootNow = status.holds.some((hold) => ROOT_HOLD_KINDS.has(hold.kind));
    if (rootBefore === rootNow) return;
    queueMicrotask(() => {
      if (this.#stopped) return;
      if (rootNow) {
        this.signal('root-held');
        return;
      }
      this.#parkedForRoot = false;
      this.#dirty = true;
      void this.#schedule();
    });
  }

  #schedule(): Promise<void> {
    this.#run ??= this.#loop().finally(() => {
      this.#run = null;
      if (this.#dirty && !this.#stopped && !this.#parkedForRoot) void this.#schedule();
    });
    return this.#run;
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      if (this.#gate.rootHeld()) {
        this.#parkedForRoot = true;
        this.#reachVerdict();
        return;
      }
      if (this.#debounceNext) await this.#sleep(this.#settleMs);
      this.#debounceNext = true;
      if (this.#stopped) return;
      if (this.#gate.rootHeld()) continue;
      const seq = this.#signalSeq;
      const first = await this.#discover();
      if (this.#stopped) return;
      if (first === null) continue;
      this.#armWatch(first);
      const trial = this.#decide(first);
      const busy = this.#noteBusy(trial);
      this.#applyHolds(trial, first, 'raise');
      if (seq !== this.#signalSeq) continue;
      if (busy) {
        if (this.#busyHeld && trial !== null) {
          this.#commit(trial);
          await this.#awaitBusyRelease(trial, first);
        }
        continue;
      }
      let confirmed = first;
      if (!this.#triviallyPlain(first)) {
        await this.#sleep(this.#settleMs);
        if (this.#stopped) return;
        if (seq !== this.#signalSeq) continue;
        const second = await this.#discover();
        if (this.#stopped) return;
        if (second === null || seq !== this.#signalSeq) continue;
        if (discoveryFingerprint(second) !== discoveryFingerprint(first)) continue;
        confirmed = second;
      }
      if (!this.#settle(confirmed)) continue;
      this.#dirty = false;
      this.#reachVerdict();
      return;
    }
  }

  #noteBusy(decision: BranchLockDecision | null): boolean {
    const busy =
      decision?.kind === 'pause' && decision.reasons.some((reason) => reason.kind === 'busy');
    if (!busy) {
      this.#busySince = null;
      this.#busyHeld = false;
      this.#warnedBusy = null;
      return false;
    }
    const now = Date.now();
    this.#busySince ??= now;
    this.#busyHeld = now - this.#busySince >= this.#busySettleMs;
    return true;
  }

  async #awaitBusyRelease(
    decision: BranchLockDecision | null,
    discovery: GitCoverageDiscovery,
  ): Promise<void> {
    const busy =
      decision?.kind === 'pause'
        ? decision.reasons.find((reason) => reason.kind === 'busy')
        : undefined;
    const marker = busy === undefined ? null : busyPath(busy, discovery);
    if (marker !== this.#warnedBusy) {
      this.#warnedBusy = marker;
      this.#log.warn(
        { marker },
        busy !== undefined && readsUnreadableGit(busy)
          ? "Git data can't be read; folder sync stays paused until it can"
          : 'a Git operation is in progress; folder sync stays paused until it finishes',
      );
    }
    const released = this.#nextSignal();
    this.#gate.endRecheck();
    this.#awaitingSignal = true;
    this.#reachVerdict();
    this.#armHeldRecheck();
    await released;
    this.#awaitingSignal = false;
  }

  #triviallyPlain(discovery: GitCoverageDiscovery): boolean {
    const lock = this.#lock;
    return (
      lock !== null &&
      isUntouched(lock) &&
      discovery.complete &&
      discovery.associations.length === 0 &&
      discovery.submodules.length === 0 &&
      this.#watch.failure === null &&
      this.#busySince === null &&
      !this.#gate.status.holds.some((hold) => GIT_HOLD_KINDS.includes(hold.kind) && isOwned(hold))
    );
  }

  #settle(discovery: GitCoverageDiscovery): boolean {
    const decision = this.#decide(discovery);
    if (decision !== null) {
      if (decision.kind === 'pause' && decision.reasons.some((reason) => reason.kind === 'busy'))
        return false;
      this.#commit(decision);
      if (decision.kind === 'settle') return false;
    }
    this.#stable = { fingerprint: discoveryFingerprint(discovery), discovery };
    this.#rememberGitEntries(discovery);
    this.#applyHolds(decision, discovery, 'raise');
    this.#gate.endRecheck();
    this.#applyHolds(decision, discovery, 'clear');
    this.#armHeldRecheck();
    this.#log.debug(
      {
        eligible: decision?.kind === 'sync',
        associations: discovery.associations.length,
        submodules: discovery.submodules.length,
        complete: discovery.complete,
      },
      'Git coverage for this folder was checked',
    );
    return true;
  }

  #commit(decision: BranchLockDecision): void {
    if (this.#lock === null) return;
    const { next } = decision;
    for (const event of decision.events) {
      this.#log.info({ ...event }, 'the branch lock for this folder changed');
    }
    const serialized = JSON.stringify(next);
    const { revision } = this.#record;
    this.#record = { kind: 'lock', lock: next, revision };
    if (serialized === this.#stored) {
      this.#clearOwnedRepair('git-policy-not-persisted');
      return;
    }
    try {
      const saved = this.#store.save(next);
      this.#record = { kind: 'lock', lock: next, revision: saved };
      this.#stored = serialized;
      this.#clearOwnedRepair('git-policy-not-persisted');
    } catch (error) {
      this.#log.error(
        { err: error },
        'the branch lock could not be recorded; folder sync stays paused',
      );
      this.#gate.raise('state-repair-needed', {
        source: GIT_COVERAGE_HOLD_SOURCE,
        cause: 'git-policy-not-persisted',
      });
    }
  }

  #observe(lock: BranchLock, discovery: GitCoverageDiscovery): BranchLockObservation {
    const nested = new Set<string>();
    for (const { coverageRoot } of lock.policy?.associations ?? [])
      if (coverageRoot !== '') nested.add(coverageRoot);
    for (const { coverageRoot } of discovery.associations)
      if (coverageRoot !== '') nested.add(coverageRoot);
    return { ...observeGitCoverageFromFiles(discovery.rootPath, [...nested]), discovery };
  }

  #decide(discovery: GitCoverageDiscovery): BranchLockDecision | null {
    const lock = this.#lock;
    if (lock === null) return null;
    const view = lock.policy === null ? plainFolderView(discovery) : discovery;
    return decideBranchLock(lock, this.#observe(lock, view), {
      now: Date.now(),
      settleMs: this.#settleMs,
    });
  }

  #reasonsOf(decision: BranchLockDecision): readonly BranchPauseReason[] {
    if (decision.kind !== 'pause') return [];
    return this.#busyHeld
      ? decision.reasons
      : decision.reasons.filter((reason) => reason.kind !== 'busy');
  }

  #rowsFor(
    decision: BranchLockDecision,
    discovery: GitCoverageDiscovery,
  ): GitAssociationEligibility[] {
    const settling =
      decision.kind === 'settle'
        ? decision.next.pending.slice(0, 1).map((entry) => settlingRow(entry.coverageRoot))
        : [];
    return eligibilityRows(decision.next.policy, discovery, this.#reasonsOf(decision), [
      ...settling,
      ...this.#extraRows(),
    ]);
  }

  #eligibilityView(discovery: GitCoverageDiscovery): GitEligibilityView {
    const decision = this.#decide(discovery);
    if (decision === null) return { kind: 'unknown', cause: 'policy-unreadable' };
    const reasons = decision.kind === 'pause' ? decision.reasons : [];
    const associations = this.#rowsFor(decision, discovery);
    const held = associations.some((row) => row.state !== 'eligible');
    return held ? { kind: 'held', reasons, associations } : { kind: 'eligible', associations };
  }

  #applyHolds(
    decision: BranchLockDecision | null,
    discovery: GitCoverageDiscovery,
    mode: 'raise' | 'clear',
  ): void {
    if (decision === null) return;
    const rows = this.#rowsFor(decision, discovery);
    const byKind = new Map<SafetyHoldKind, GitAssociationEligibility[]>();
    for (const row of rows) {
      if (row.state === 'eligible') continue;
      const kind = HOLD_FOR_STATE[row.state];
      const list = byKind.get(kind) ?? [];
      list.push(row);
      byKind.set(kind, list);
    }
    const encoded = JSON.stringify(rows);
    const held = this.#gate.status.holds;
    for (const kind of GIT_HOLD_KINDS) {
      const current = held.find((hold) => hold.kind === kind);
      const matching = byKind.get(kind);
      if (matching === undefined) {
        if (mode === 'clear' && isOwned(current)) {
          this.#gate.clear(kind);
          this.#log.info({ hold: kind }, 'a Git coverage hold was cleared');
        }
        continue;
      }
      if (mode !== 'raise') continue;
      const detail = this.#detailFor(matching, encoded);
      if (current === undefined) {
        this.#gate.raise(kind, detail);
        this.#log.warn(
          { hold: kind, reason: matching[0]?.state ?? null, count: matching.length },
          'Git coverage paused folder sync',
        );
      } else if (isOwned(current)) {
        this.#gate.reviseHold(kind, detail);
      }
    }
  }

  #detailFor(rows: readonly GitAssociationEligibility[], encoded: string): SafetyHoldDetail {
    const first = rows[0];
    return {
      source: GIT_COVERAGE_HOLD_SOURCE,
      policyRevision: this.policyRevision,
      reason: first?.state ?? null,
      coverageRoot: first?.coverageRoot ?? null,
      expectedRef: first?.expectedRef ?? null,
      actualRef: first?.actualRef ?? null,
      cause: first?.cause ?? null,
      path: first?.path ?? null,
      count: rows.length,
      associations: encoded,
    };
  }

  #rememberGitEntries(discovery: GitCoverageDiscovery): void {
    const dirs = new Set([
      ...gitEntryDirs(discovery),
      ...this.#notedEntries,
      ...this.#gitEntries.keys(),
    ]);
    this.#gitEntries.clear();
    this.#notedEntries.clear();
    for (const dir of dirs) {
      if (this.#gitEntries.size >= MAX_REMEMBERED_GIT_ENTRIES) break;
      const abs =
        dir === ''
          ? join(this.#gate.rootPath, '.git')
          : join(this.#gate.rootPath, ...dir.split('/'), '.git');
      this.#gitEntries.set(dir, entryState(abs));
    }
  }

  #armWatch(discovery: GitCoverageDiscovery | null): void {
    const policy = this.#lock?.policy ?? null;
    const rootPath = discovery?.rootPath ?? this.#gate.rootPath;
    const targets = gitWatchTargets(rootPath, policy, discovery);
    const gitDirs = new Set([
      ...(discovery?.associations ?? []).map((association) => association.gitDir),
      ...(policy?.associations ?? []).map((association) => association.gitDir),
    ]);
    for (const gitDir of gitDirs) {
      for (const marker of GIT_OPERATION_MARKERS)
        targets.push({ path: join(gitDir, marker), role: 'index' });
      targets.push({ path: join(gitDir, 'HEAD.lock'), role: 'head' });
    }
    const worktreeRoots = [
      ...(discovery?.associations ?? []).map((association) => association.worktreeRoot),
      ...(policy?.associations ?? []).map((association) => association.worktreeRoot),
    ];
    this.#watch.update(
      rootPath,
      targets,
      worktreeRoots,
      [...gitDirs].map((gitDir) => join(gitDir, 'HEAD')),
    );
  }

  async #discover(): Promise<GitCoverageDiscovery | null> {
    if (this.#gate.rootHeld()) return null;
    let isDirExcluded: ((relDir: string) => boolean) | null;
    try {
      isDirExcluded = this.#exclusion();
    } catch (error) {
      this.#log.warn(
        { err: error },
        'the folder exclusions could not be read for a Git coverage check',
      );
      return unverifiedDiscovery(this.#gate.rootPath, 'the folder exclusions could not be read');
    }
    if (isDirExcluded === null) return null;
    const discovery = await discoverGitCoverage(this.#gate.rootPath, {
      isDirExcluded,
      signal: this.#abort.signal,
      ...(this.#options.git === undefined ? {} : { git: this.#options.git }),
      ...(this.#options.limits === undefined ? {} : { limits: this.#options.limits }),
    });
    if (this.#stopped) return null;
    if (discovery.issues.some((issue) => issue.reason === 'root-unavailable'))
      this.#gate.checkRoot();
    return this.#gate.rootHeld() ? null : discovery;
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const pending = {
        timer: setTimeout(() => {
          this.#timers.delete(pending);
          resolve();
        }, ms),
        done: resolve,
      };
      this.#timers.add(pending);
    });
  }
}
