import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { folderSyncAction } from '@inkeep/openknowledge-core';
import {
  GIT_BUSY_MARKERS,
  GIT_HEAD_LOCK,
  GIT_HEAD_MALFORMED,
  GIT_HEAD_UNREADABLE_PREFIX,
  GIT_INDEX_LOCK,
  GIT_OPERATION_MARKERS,
  GIT_REFTABLE_CHANGED,
  GIT_REFTABLE_LIST_LOCK,
  GIT_REFTABLE_UNREADABLE_PREFIX,
  headBranchLabel,
  isUnreadableGitMarker,
  readBrainHeadState,
} from '@inkeep/openknowledge-core/git-repository';
import {
  FOLDER_SYNC_MAX_REPOSITORIES,
  type KnownFolderSync,
  type KnownFolderSyncPause,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/server';
import {
  type BranchLock,
  type BranchLockDecision,
  type BranchLockObservation,
  type BranchPauseReason,
  decideBranchLock,
  type GitCoverageIssue,
  type GitHeadState,
  NO_BRANCH_LOCK,
  observeGitCoverageFromFiles,
  parseBranchLock,
  switchBranchLock,
} from '@inkeep/openknowledge-daemon/git-coverage';
import {
  type FolderBranchCheck,
  type FolderSyncHold,
  getLogger,
} from '@inkeep/openknowledge-server';
import type {
  BrainTransaction,
  Synchronous,
} from '@inkeep/openknowledge-sqlite-storage/db/contract';

export type GitFenceObservation =
  | { readonly kind: 'absent' }
  | { readonly kind: 'steady'; readonly key: string }
  | { readonly kind: 'busy'; readonly reasons: readonly string[] };

export class GitTransitionDuringPass extends Error {
  constructor() {
    super('Git changed the worktree during a file sync pass');
    this.name = 'GitTransitionDuringPass';
  }
}

export interface BranchLockStore {
  load(): Promise<string | undefined>;
  save(serialized: string): Promise<void>;
}

export type FencePauseReason = BranchPauseReason | { readonly kind: 'lock-unreadable' };

export interface BranchLockState {
  readonly lock: BranchLock;
  readonly reasons: readonly FencePauseReason[];
}

export interface LocalGitFenceOptions {
  readonly store?: BranchLockStore;
  readonly now?: () => number;
  readonly settleMs?: number;
}

export interface FolderPauseObservation {
  readonly hold: FolderSyncHold & { readonly clearsByItself: boolean };
}

export interface BranchSwitchExpectation {
  readonly branch?: string;
  readonly repositories?: readonly { readonly path: string; readonly branch: string }[];
}

export type BranchSwitchResult =
  | { readonly kind: 'switched'; readonly lock: BranchLock }
  | {
      readonly kind: 'refused';
      readonly reasons: readonly FencePauseReason[];
      readonly pauses: readonly KnownFolderSyncPause[];
      readonly description: string;
    }
  | {
      readonly kind: 'not-checked-out';
      readonly branch: string;
      readonly checkedOutBranches: readonly (string | null)[];
    };

export type GitHistoryMark = string | null | undefined;

const log = getLogger('local-git-fence');

export const GIT_TRANSITION_FENCE = 'git-transition-in-progress';
export const GIT_SETTLING_FENCE = 'git-settling';

export const GIT_FENCE_POLL_MS = 250;
export const BRANCH_SETTLE_MS = 3 * GIT_FENCE_POLL_MS;
export const SHORT_HOLD_WAIT_MS = 5_000;

const SHORT_GIT_FENCES: ReadonlySet<string> = new Set([
  GIT_INDEX_LOCK,
  GIT_HEAD_LOCK,
  GIT_REFTABLE_LIST_LOCK,
  GIT_REFTABLE_CHANGED,
  GIT_TRANSITION_FENCE,
  GIT_SETTLING_FENCE,
]);

const TRANSITION_FENCES: ReadonlySet<string> = new Set([
  GIT_REFTABLE_CHANGED,
  GIT_TRANSITION_FENCE,
  GIT_SETTLING_FENCE,
]);

const OPERATION_FENCES: ReadonlySet<string> = new Set(GIT_BUSY_MARKERS);

const GIT_DIR_MARK_PATHS = [
  'HEAD',
  GIT_HEAD_LOCK,
  'index',
  'reftable/tables.list',
  ...GIT_OPERATION_MARKERS,
];
const COMMON_DIR_MARK_PATHS = ['reftable/tables.list', GIT_REFTABLE_LIST_LOCK];

const PAUSE_LABEL_SEPARATOR = '@';
const PAUSE_LABEL_FIELD = ':';

function escapeLabelField(field: string): string {
  return field.replaceAll('%', '%25').replaceAll(PAUSE_LABEL_FIELD, '%3A');
}

function unescapeLabelField(field: string): string {
  return field.replaceAll('%3A', PAUSE_LABEL_FIELD).replaceAll('%25', '%');
}

function branchLabel(ref: string | null | undefined): string | null {
  return ref === null || ref === undefined ? null : headBranchLabel({ kind: 'branch', ref });
}

function checkedOutLabel(head: GitHeadState): string | null {
  return head.kind === 'branch' ? branchLabel(head.ref) : null;
}

const NAMED_BRANCH_PAUSES: ReadonlySet<KnownFolderSyncPause['kind']> = new Set([
  'lock_unreadable',
  'mismatch',
  'detached',
  'ref_missing',
  'git_removed',
]);

function folderSyncPause(
  reason: FencePauseReason,
  locked: ReadonlyMap<string, string | null>,
  checkedOut: ReadonlyMap<string, string | null>,
  transientBusy: 'drop' | 'keep',
): KnownFolderSyncPause | null {
  const at = (
    kind: KnownFolderSyncPause['kind'],
    root: string | null,
    lockedRef?: string | null,
    checkedOutRef?: string | null,
  ): KnownFolderSyncPause => {
    const path = root ?? '';
    return {
      kind,
      path,
      lockedBranch: lockedRef === undefined ? (locked.get(path) ?? null) : branchLabel(lockedRef),
      checkedOutBranch:
        checkedOutRef === undefined ? (checkedOut.get(path) ?? null) : branchLabel(checkedOutRef),
    };
  };
  switch (reason.kind) {
    case 'lock-unreadable':
      return at('lock_unreadable', '', null);
    case 'mismatch':
      return at('mismatch', reason.coverageRoot, reason.lockedRef, reason.checkedOutRef);
    case 'detached':
      return at('detached', reason.coverageRoot, reason.lockedRef, null);
    case 'ref-missing':
      return at('ref_missing', reason.coverageRoot, reason.lockedRef);
    case 'repository-changed':
      return at('repository_changed', reason.coverageRoot, undefined, reason.checkedOutRef);
    case 'git-removed':
      return at('git_removed', reason.coverageRoot, reason.lockedRef, null);
    case 'busy':
      if (transientBusy === 'drop' && gitFenceClearsByItself(reason.markers)) return null;
      return at(
        reason.markers.some(isUnreadableGitMarker) ? 'unreadable' : 'busy',
        reason.coverageRoot,
      );
    case 'unreadable':
      return at('unreadable', reason.coverageRoot);
    case 'submodule':
      return at('submodule', reason.path, null, null);
  }
}

function lockedBranches(lock: BranchLock): ReadonlyMap<string, string | null> {
  return new Map(
    (lock.policy?.associations ?? []).map(({ coverageRoot, branchRef }) => [
      coverageRoot,
      branchLabel(branchRef),
    ]),
  );
}

export function folderSyncOf(
  lock: BranchLock,
  reasons: readonly FencePauseReason[],
  checkedOut: ReadonlyMap<string, string | null>,
): KnownFolderSync {
  const locked = lockedBranches(lock);
  const repositories = [...new Set([...locked.keys(), ...checkedOut.keys()])]
    .sort()
    .slice(0, FOLDER_SYNC_MAX_REPOSITORIES)
    .map((path) => ({
      path,
      lockedBranch: locked.get(path) ?? null,
      checkedOutBranch: checkedOut.get(path) ?? null,
    }));
  const pauses = reasons
    .map((reason) => folderSyncPause(reason, locked, checkedOut, 'drop'))
    .filter((pause) => pause !== null)
    .slice(0, FOLDER_SYNC_MAX_REPOSITORIES);
  const [first, ...rest] = pauses;
  if (first === undefined) return { kind: 'syncing', repositories };
  return {
    kind: 'paused',
    repositories,
    pauses: [first, ...rest],
    action: folderSyncAction(pauses, checkedOut.size),
  };
}

export function gitFenceClearsByItself(reasons: readonly string[]): boolean {
  return reasons.every((reason) => SHORT_GIT_FENCES.has(reason));
}

export function onlyGitTransitionFences(reasons: readonly string[]): boolean {
  return reasons.every((reason) => TRANSITION_FENCES.has(reason));
}

function rootLabel(coverageRoot: string | null): string {
  return coverageRoot === null || coverageRoot === '' ? '.' : coverageRoot;
}

function pauseReasonLabel(reason: Exclude<FencePauseReason, { readonly kind: 'busy' }>): string {
  const at = (root: string | null, ...details: readonly (string | null)[]): string =>
    [`${reason.kind}${PAUSE_LABEL_SEPARATOR}${escapeLabelField(rootLabel(root))}`]
      .concat(details.map((detail) => escapeLabelField(detail ?? '')))
      .join(PAUSE_LABEL_FIELD);
  switch (reason.kind) {
    case 'lock-unreadable':
      return at(null);
    case 'mismatch':
      return at(reason.coverageRoot, reason.lockedRef, reason.checkedOutRef);
    case 'detached':
    case 'ref-missing':
    case 'git-removed':
      return at(reason.coverageRoot, reason.lockedRef);
    case 'repository-changed':
      return at(reason.coverageRoot, reason.checkedOutRef);
    case 'unreadable':
      return at(reason.coverageRoot, reason.cause);
    case 'submodule':
      return at(reason.path);
  }
}

function pauseReasonLabels(reasons: readonly FencePauseReason[]): string[] {
  return reasons.flatMap((reason) =>
    reason.kind === 'busy' ? [...reason.markers] : [pauseReasonLabel(reason)],
  );
}

function parsePauseLabel(
  label: string,
):
  | { readonly kind: string; readonly root: string; readonly details: readonly string[] }
  | undefined {
  const at = label.indexOf(PAUSE_LABEL_SEPARATOR);
  if (at < 0) return undefined;
  const [root = '', ...details] = label
    .slice(at + 1)
    .split(PAUSE_LABEL_FIELD)
    .map(unescapeLabelField);
  return { kind: label.slice(0, at), root, details };
}

function describeBranchRef(ref: string | undefined): string {
  if (ref === undefined || ref === '') return 'no branch';
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

function describePauseLabel(label: string): string | undefined {
  const parsed = parsePauseLabel(label);
  if (parsed === undefined) return undefined;
  const { kind, root, details } = parsed;
  const where = root === '.' ? 'this folder' : `the repository at ${root}`;
  switch (kind) {
    case 'lock-unreadable':
      return "this brain's record of which branch it syncs from can't be read; sync from the checked-out branch to resume";
    case 'mismatch':
      return `${where} is on ${describeBranchRef(details[1])} but folder sync is locked to ${describeBranchRef(details[0])}; check out ${describeBranchRef(details[0])} to resume`;
    case 'detached':
      return `${where} has a detached HEAD; check out ${details[0] === undefined || details[0] === '' ? 'a branch' : describeBranchRef(details[0])} to resume`;
    case 'ref-missing':
      return `${where} no longer has the branch ${describeBranchRef(details[0])} that folder sync is locked to; restore it or switch the brain's branch`;
    case 'git-removed':
      return `${where} lost its .git while folder sync was paused; restore it or switch the brain's branch`;
    case 'repository-changed':
      return `${where} is a different repository than the one folder sync is locked to; restore the original or switch the brain's branch`;
    case 'unreadable':
      return details[0] === 'metadata-malformed'
        ? `the Git metadata of ${where} is malformed; if this is a moved Git worktree, run git worktree repair <this folder> from the main repository, otherwise remove the .git file or restore the repository`
        : `the Git metadata of ${where} cannot be read (${details[0] ?? 'unknown'}); check that the repository is readable`;
    case 'submodule':
      return `${where} is a Git submodule, which folder sync does not follow`;
    default:
      return undefined;
  }
}

export function describeGitFence(reasons: readonly string[]): string {
  const operations = reasons.filter((reason) => OPERATION_FENCES.has(reason));
  const parts: string[] = [];
  for (const reason of reasons) {
    const described = describePauseLabel(reason);
    if (described !== undefined) parts.push(described);
    else if (reason.startsWith(GIT_REFTABLE_UNREADABLE_PREFIX))
      parts.push(
        `Git could not read this repository's refs (${reason.slice(GIT_REFTABLE_UNREADABLE_PREFIX.length)}); check that the repository is readable`,
      );
    else if (reason === GIT_HEAD_MALFORMED)
      parts.push("this repository's HEAD file is malformed; restore it");
    else if (reason.startsWith(GIT_HEAD_UNREADABLE_PREFIX))
      parts.push(
        `this repository's HEAD file cannot be read (${reason.slice(GIT_HEAD_UNREADABLE_PREFIX.length)}); check that the repository is readable`,
      );
  }
  if (operations.length > 0)
    parts.push(
      `a Git operation is in progress (${operations.join(', ')}); finish or abort it${
        operations.includes(GIT_INDEX_LOCK)
          ? '; if no Git command is running, .git/index.lock is stale and can be removed'
          : ''
      }`,
    );
  if (reasons.includes(GIT_SETTLING_FENCE))
    parts.push('Git metadata is changing; folder sync waits for it to settle');
  if (reasons.includes(GIT_TRANSITION_FENCE) || reasons.includes(GIT_REFTABLE_CHANGED))
    parts.push('Git changed the worktree during the sync; the next pass continues');
  return parts.join('; ');
}

function gitEntryMark(path: string): string {
  try {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (entry === undefined) return 'absent';
    return `${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`;
  } catch (cause) {
    return `unreadable:${boundedErrnoCode(cause) ?? 'unknown'}`;
  }
}

function dotGitSettleMark(path: string): string {
  try {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (entry === undefined) return 'absent';
    if (entry.isDirectory()) return `directory:${entry.ino}`;
    return `${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`;
  } catch (cause) {
    return `unreadable:${boundedErrnoCode(cause) ?? 'unknown'}`;
  }
}

function historyEntryMark(path: string): string | undefined {
  try {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return entry === undefined ? 'absent' : `${entry.ino}:${entry.size}:${entry.mtimeNs}`;
  } catch {
    return undefined;
  }
}

export function nestedRepositoryRoot(relPath: string): string | undefined {
  const segments = relPath.split('/');
  const at = segments.indexOf('.git');
  return at > 0 ? segments.slice(0, at).join('/') : undefined;
}

function leavesFolder(relPath: string): boolean {
  return relPath === '..' || relPath.startsWith(`..${sep}`) || isAbsolute(relPath);
}

function issueRoot(folder: string, issue: GitCoverageIssue): string | undefined {
  if (issue.absPath === null) return undefined;
  let relPath = relative(folder, issue.absPath);
  if (leavesFolder(relPath)) {
    try {
      relPath = relative(realpathSync(folder), issue.absPath);
    } catch {
      return undefined;
    }
  }
  if (leavesFolder(relPath)) return undefined;
  return nestedRepositoryRoot(relPath.split(sep).join('/'));
}

function locateUnreadable(
  reasons: readonly BranchPauseReason[],
  folder: string,
  issues: readonly GitCoverageIssue[],
): readonly BranchPauseReason[] {
  const unplaced = [...issues];
  return reasons.map((reason) => {
    if (reason.kind !== 'unreadable' || reason.coverageRoot !== null) return reason;
    const at = unplaced.findIndex(({ reason: cause }) => cause === reason.cause);
    if (at < 0) return reason;
    const [issue] = unplaced.splice(at, 1);
    const coverageRoot = issue === undefined ? undefined : issueRoot(folder, issue);
    return coverageRoot === undefined ? reason : { ...reason, coverageRoot };
  });
}

interface MarkedRepository {
  readonly coverageRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

function logBytes(path: string): number | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return undefined;
  }
}

function headMovesMark(gitDir: string, commonDir: string, head: GitHeadState): string {
  const headLog = logBytes(join(gitDir, 'logs', 'HEAD'));
  const branchLog =
    head.kind === 'branch' ? logBytes(join(commonDir, 'logs', ...head.ref.split('/'))) : 0;
  const movesOffBranch =
    headLog === undefined || branchLog === undefined ? 'unreadable' : String(headLog - branchLog);
  const reftable = historyEntryMark(join(commonDir, 'reftable', 'tables.list')) ?? 'unreadable';
  return `${movesOffBranch}~${reftable}`;
}

function headKey(head: GitHeadState): string {
  return head.kind === 'branch' ? `branch:${head.ref}` : head.kind;
}

export class LocalGitFence {
  readonly #folder: string;
  readonly #store: BranchLockStore | undefined;
  readonly #now: () => number;
  readonly #settleMs: number;
  readonly #knownRoots = new Set<string>();
  readonly #listeners = new Set<(state: BranchLockState) => void>();
  #lock: BranchLock = NO_BRANCH_LOCK;
  #persisted: string | undefined;
  #queued: string | undefined;
  #inFlight: string | undefined;
  #writing: Promise<void> | undefined;
  #saveFailing = false;
  readonly #outsideCallerContext: <R>(work: () => R) => R = AsyncLocalStorage.snapshot();
  #reasons: readonly FencePauseReason[] = [];
  #lockUnreadable = false;
  #pausedKey: string | undefined;
  #stateKey = '';
  #settling = false;
  #repositories: readonly MarkedRepository[] = [];
  #checkedOut: ReadonlyMap<string, string | null> = new Map();
  #accepted: string | undefined;
  #markSeen: { readonly mark: string; readonly since: number } | undefined;

  constructor(folder: string, options: LocalGitFenceOptions = {}) {
    this.#folder = folder;
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#settleMs = options.settleMs ?? BRANCH_SETTLE_MS;
  }

  async load(): Promise<void> {
    const stored = await this.#store?.load();
    if (stored === undefined) return;
    let record: unknown;
    try {
      record = JSON.parse(stored);
    } catch (err) {
      this.#holdUnreadableLock('json', err);
      return;
    }
    const parsed = parseBranchLock(record);
    if (parsed === null) {
      this.#holdUnreadableLock('shape', undefined);
      return;
    }
    this.#lock = parsed;
    this.#persisted = stored;
    for (const { coverageRoot } of parsed.policy?.associations ?? [])
      if (coverageRoot !== '') this.#knownRoots.add(coverageRoot);
  }

  #holdUnreadableLock(failure: 'json' | 'shape', err: unknown): void {
    this.#lockUnreadable = true;
    log.error(
      { err, folder: this.#folder, failure, outcome: 'branch-lock-unreadable' },
      'The saved branch lock could not be read, so folder sync is paused until it syncs from the checked-out branch',
    );
  }

  observe(): GitFenceObservation {
    const observation = observeGitCoverageFromFiles(this.#folder, [...this.#knownRoots]);
    const now = this.#now();
    if (this.#lockUnreadable) {
      const reasons = this.#unreadableLockReasons(observation);
      this.#apply(
        { kind: 'pause', next: this.#lock, reasons: [], events: [] },
        observation,
        reasons,
      );
      this.#markSettled(now);
      return this.#publish({ kind: 'busy', reasons: pauseReasonLabels(reasons) });
    }
    const decided = decideBranchLock(this.#lock, observation, { now, settleMs: this.#settleMs });
    const decision: BranchLockDecision =
      decided.kind === 'pause'
        ? {
            ...decided,
            reasons: locateUnreadable(decided.reasons, this.#folder, observation.discovery.issues),
          }
        : decided;
    this.#apply(decision, observation);
    const settled = this.#markSettled(now);
    const observed = this.#observationOf(decision, observation);
    return this.#publish(
      observed.kind === 'steady' && !settled
        ? { kind: 'busy', reasons: [GIT_SETTLING_FENCE] }
        : observed,
    );
  }

  #publish(observed: GitFenceObservation): GitFenceObservation {
    this.#settling = observed.kind === 'busy' && observed.reasons.includes(GIT_SETTLING_FENCE);
    this.#tellListenersOfChange();
    return observed;
  }

  #markSettled(now: number): boolean {
    const mark = this.#settleMark();
    if (this.#markSeen === undefined)
      this.#markSeen = { mark, since: Math.min(now, this.#newestMarkTime()) };
    else if (this.#markSeen.mark !== mark) this.#markSeen = { mark, since: now };
    return now - this.#markSeen.since >= this.#settleMs;
  }

  #unreadableLockReasons(observation: BranchLockObservation): readonly FencePauseReason[] {
    const detached: FencePauseReason[] = observation.discovery.associations
      .filter(({ head }) => head.kind === 'detached')
      .map(({ coverageRoot }) => ({ kind: 'detached', coverageRoot, lockedRef: null }));
    return [{ kind: 'lock-unreadable' }, ...detached];
  }

  #newestMarkTime(): number {
    let newest = Number.NEGATIVE_INFINITY;
    const dotGits = new Set(this.#dotGits());
    for (const path of this.#markedPaths()) {
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry !== undefined && !(dotGits.has(path) && entry.isDirectory()))
          newest = Math.max(newest, Math.floor(entry.mtimeMs));
      } catch {
        return Number.POSITIVE_INFINITY;
      }
    }
    return newest;
  }

  pausedFolder(): FolderPauseObservation | undefined {
    const observed = this.observe();
    if (observed.kind !== 'busy') return undefined;
    return {
      hold: {
        pause: this.#primaryPause(this.#reasons),
        description: describeGitFence(observed.reasons),
        clearsByItself: gitFenceClearsByItself(observed.reasons),
      },
    };
  }

  #primaryPause(reasons: readonly FencePauseReason[]): KnownFolderSyncPause {
    const locked = lockedBranches(this.#lock);
    const pauses = reasons
      .map((reason) => folderSyncPause(reason, locked, this.#checkedOut, 'keep'))
      .filter((pause) => pause !== null);
    return (
      pauses.find(({ kind }) => NAMED_BRANCH_PAUSES.has(kind)) ??
      pauses[0] ?? {
        kind: 'busy',
        path: '',
        lockedBranch: locked.get('') ?? null,
        checkedOutBranch: this.#checkedOut.get('') ?? null,
      }
    );
  }

  switchToCheckedOut(expected: BranchSwitchExpectation = {}): BranchSwitchResult {
    const observation = observeGitCoverageFromFiles(this.#folder, [...this.#knownRoots]);
    const associations = [...observation.discovery.associations].sort((a, b) =>
      a.coverageRoot < b.coverageRoot ? -1 : 1,
    );
    const checkedOut = new Map(
      associations.map(({ coverageRoot, head }) => [coverageRoot, checkedOutLabel(head)]),
    );
    const { branch: everyBranch, repositories } = expected;
    const paths =
      associations.length === 0 ? [''] : associations.map(({ coverageRoot }) => coverageRoot);
    const expectations = [
      ...(everyBranch === undefined ? [] : paths.map((path) => ({ path, branch: everyBranch }))),
      ...(repositories ?? []),
    ];
    const mismatch =
      expectations.find(({ path, branch }) => checkedOut.get(path) !== branch) ??
      (repositories !== undefined && repositories.length !== checkedOut.size
        ? repositories[0]
        : undefined);
    if (mismatch !== undefined) {
      log.info(
        { outcome: 'branch-lock-switch-not-checked-out' },
        'Folder sync did not switch: a confirmed branch is no longer checked out',
      );
      return {
        kind: 'not-checked-out',
        branch: mismatch.branch,
        checkedOutBranches: [...checkedOut.values()],
      };
    }
    const result = switchBranchLock(this.#lock, observation);
    if (result.kind === 'refused') {
      const refusals = locateUnreadable(result.reasons, this.#folder, observation.discovery.issues);
      log.info(
        {
          kinds: [...new Set(refusals.map(({ kind }) => kind))].sort().join(','),
          outcome: 'branch-lock-switch-refused',
        },
        'Folder sync did not switch to the checked-out branch',
      );
      const locked = lockedBranches(this.#lock);
      const checkedOut = new Map(
        observation.discovery.associations.map(({ coverageRoot, head }) => [
          coverageRoot,
          checkedOutLabel(head),
        ]),
      );
      return {
        kind: 'refused',
        reasons: refusals,
        pauses: refusals
          .map((reason) => folderSyncPause(reason, locked, checkedOut, 'keep'))
          .filter((pause) => pause !== null),
        description: describeGitFence(pauseReasonLabels(refusals)),
      };
    }
    this.#lockUnreadable = false;
    this.#apply({ kind: 'sync', next: result.next, events: [] }, observation);
    this.#tellListenersOfChange();
    log.info({ outcome: 'branch-lock-switched' }, 'Folder sync switched to the checked-out branch');
    return { kind: 'switched', lock: this.#lock };
  }

  #observationOf(
    decision: BranchLockDecision,
    observation: BranchLockObservation,
  ): GitFenceObservation {
    switch (decision.kind) {
      case 'pause':
        return { kind: 'busy', reasons: pauseReasonLabels(decision.reasons) };
      case 'settle':
        return { kind: 'busy', reasons: [GIT_SETTLING_FENCE] };
      case 'sync': {
        const { associations } = observation.discovery;
        if (associations.length === 0 && decision.next.policy === null) return { kind: 'absent' };
        const heads = associations.map(
          ({ coverageRoot, head, gitDir, commonDir }) =>
            `${coverageRoot}=${headKey(head)}@${headMovesMark(gitDir, commonDir, head)}`,
        );
        const locked = (decision.next.policy?.associations ?? []).map(
          ({ coverageRoot, branchRef }) => `${coverageRoot}=${branchRef}`,
        );
        return { kind: 'steady', key: JSON.stringify([heads, locked]) };
      }
    }
  }

  #apply(
    decision: BranchLockDecision,
    observation: BranchLockObservation,
    held: readonly FencePauseReason[] = [],
  ): void {
    const { discovery } = observation;
    this.#repositories = discovery.associations.map(({ coverageRoot, gitDir, commonDir }) => ({
      coverageRoot,
      gitDir,
      commonDir,
    }));
    this.#checkedOut = new Map(
      discovery.associations.map(({ coverageRoot, head }) => [coverageRoot, checkedOutLabel(head)]),
    );
    const kept = new Set([
      ...discovery.associations.map(({ coverageRoot }) => coverageRoot),
      ...(decision.next.policy?.associations ?? []).map(({ coverageRoot }) => coverageRoot),
    ]);
    const unreadableRoots = new Set(
      discovery.issues
        .map((issue) => issueRoot(this.#folder, issue))
        .filter((root) => root !== undefined),
    );
    for (const root of this.#knownRoots)
      if (!kept.has(root) && !unreadableRoots.has(root) && !this.#hasGitEntry(root))
        this.#knownRoots.delete(root);

    for (const event of decision.events) {
      switch (event.kind) {
        case 'adopted':
          log.info(
            { coverageRoot: event.coverageRoot, outcome: 'branch-lock-adopted' },
            `Folder sync locked to branch ${describeBranchRef(event.ref)}`,
          );
          break;
        case 'followed':
          log.info(
            { coverageRoot: event.coverageRoot, outcome: 'branch-lock-followed' },
            `Folder sync follows the branch renamed from ${describeBranchRef(event.from)} to ${describeBranchRef(event.to)}`,
          );
          break;
        case 'dropped':
          log.info(
            { coverageRoot: event.coverageRoot, outcome: 'branch-lock-dropped' },
            'Folder sync dropped the lock on a repository that is gone',
          );
      }
    }

    const reasons: readonly FencePauseReason[] =
      decision.kind === 'pause' ? [...held, ...decision.reasons] : [];
    const labels = pauseReasonLabels(reasons);
    const pausedKey = labels.filter((label) => !SHORT_GIT_FENCES.has(label)).join(',');
    if (decision.kind === 'pause' && pausedKey !== this.#pausedKey) {
      const kinds = [...new Set(reasons.map(({ kind }) => kind))].sort().join(',');
      log[gitFenceClearsByItself(labels) ? 'info' : 'warn'](
        { kinds, reasons: labels, outcome: 'branch-lock-paused' },
        `Folder sync is paused: ${describeGitFence(labels)}`,
      );
      this.#pausedKey = pausedKey;
    } else if (decision.kind === 'sync' && this.#pausedKey !== undefined) {
      log.info({ outcome: 'branch-lock-resumed' }, 'Folder sync resumed');
      this.#pausedKey = undefined;
    }

    const serialized = JSON.stringify(decision.next);
    this.#lock = decision.next;
    this.#reasons = reasons;
    if (!this.#lockUnreadable) this.#persist(serialized);
  }

  #tellListenersOfChange(): void {
    const stateKey = [
      JSON.stringify(this.#lock),
      pauseReasonLabels(this.#reasons).join('|'),
      JSON.stringify([...this.#checkedOut]),
      this.#settling ? GIT_SETTLING_FENCE : '',
    ].join('|');
    if (stateKey === this.#stateKey) return;
    this.#stateKey = stateKey;
    const state = this.state();
    for (const listener of this.#listeners) {
      try {
        listener(state);
      } catch (err) {
        log.warn(
          { err, outcome: 'branch-lock-listener-failed' },
          'A branch lock listener failed, and the fence went on to the next one',
        );
      }
    }
  }

  #persist(serialized: string): void {
    if (this.#store === undefined) return;
    const newest = this.#queued ?? this.#inFlight ?? this.#persisted;
    if (serialized === newest) return;
    this.#queued = serialized;
    const store = this.#store;
    this.#writing ??= this.#outsideCallerContext(() => this.#drain(store));
  }

  async #drain(store: BranchLockStore): Promise<void> {
    while (this.#queued !== undefined) {
      const serialized = this.#queued;
      this.#queued = undefined;
      this.#inFlight = serialized;
      try {
        await store.save(serialized);
        this.#persisted = serialized;
        if (this.#saveFailing) {
          this.#saveFailing = false;
          log.info(
            { outcome: 'branch-lock-save-recovered' },
            'The branch lock was saved after earlier saves failed',
          );
        }
      } catch (err) {
        if (!this.#saveFailing)
          log.error(
            { err, outcome: 'branch-lock-save-failed' },
            'The branch lock could not be saved, so a restart may not remember it; further failures are not logged until a save succeeds',
          );
        this.#saveFailing = true;
      } finally {
        this.#inFlight = undefined;
      }
    }
    this.#writing = undefined;
  }

  async persisted(): Promise<boolean> {
    while (this.#writing !== undefined) await this.#writing;
    return this.#store === undefined || this.#persisted === JSON.stringify(this.#lock);
  }

  state(): BranchLockState {
    return { lock: this.#lock, reasons: this.#reasons };
  }

  folderSync(): KnownFolderSync {
    return folderSyncOf(this.#lock, this.#reasons, this.#checkedOut);
  }

  currentLock(): BranchLock {
    return this.#lock;
  }

  pauseReasons(): readonly FencePauseReason[] {
    return this.#reasons;
  }

  onChange(listener: (state: BranchLockState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  syncedBranch(): string | undefined {
    const ref = this.#lock.policy?.associations.find(
      ({ coverageRoot }) => coverageRoot === '',
    )?.branchRef;
    if (ref !== undefined && ref !== '') return headBranchLabel({ kind: 'branch', ref });
    return readBrainHeadState(this.#folder).branch ?? undefined;
  }

  learnNestedRoot(coverageRoot: string): boolean {
    if (coverageRoot === '' || this.#knownRoots.has(coverageRoot)) return false;
    this.#knownRoots.add(coverageRoot);
    return true;
  }

  #hasGitEntry(coverageRoot: string): boolean {
    const dotGit = join(this.#folder, ...coverageRoot.split('/'), '.git');
    return gitEntryMark(dotGit) !== 'absent';
  }

  #dotGits(): string[] {
    return ['', ...this.#knownRoots].map((root) =>
      join(this.#folder, ...root.split('/').filter((part) => part !== ''), '.git'),
    );
  }

  #markedPaths(): string[] {
    const paths = this.#dotGits().flatMap((dotGit) => [
      dotGit,
      ...GIT_DIR_MARK_PATHS.map((name) => join(dotGit, ...name.split('/'))),
    ]);
    for (const { gitDir, commonDir } of this.#repositories) {
      for (const name of GIT_DIR_MARK_PATHS) paths.push(join(gitDir, ...name.split('/')));
      for (const name of COMMON_DIR_MARK_PATHS) paths.push(join(commonDir, ...name.split('/')));
    }
    return paths;
  }

  operationMark(): string {
    return this.#markedPaths().map(gitEntryMark).join('|');
  }

  #settleMark(): string {
    const dotGits = new Set(this.#dotGits());
    return this.#markedPaths()
      .map((path) => (dotGits.has(path) ? dotGitSettleMark(path) : gitEntryMark(path)))
      .join('|');
  }

  historyMark(): GitHistoryMark {
    if (this.#repositories.length === 0) return undefined;
    const lockedRefs = new Map(
      (this.#lock.policy?.associations ?? []).map(({ coverageRoot, branchRef }) => [
        coverageRoot,
        branchRef,
      ]),
    );
    const parts: (string | undefined)[] = [];
    for (const { coverageRoot, gitDir, commonDir } of this.#repositories) {
      const ref = lockedRefs.get(coverageRoot);
      parts.push(
        historyEntryMark(join(gitDir, 'index')),
        ref === undefined ? 'none' : historyEntryMark(join(commonDir, 'logs', ...ref.split('/'))),
        historyEntryMark(join(commonDir, 'reftable', 'tables.list')),
      );
    }
    return parts.includes(undefined) ? null : JSON.stringify(parts);
  }

  accept(observation: GitFenceObservation): void {
    this.#accepted = observation.kind === 'steady' ? `steady:${observation.key}` : observation.kind;
  }

  unchanged(): boolean {
    if (this.#accepted === 'absent' && this.#knownRoots.size === 0) return true;
    const current = this.observe();
    if (this.#accepted === undefined) return current.kind !== 'busy';
    return (current.kind === 'steady' ? `steady:${current.key}` : current.kind) === this.#accepted;
  }

  assertUnchanged(): void {
    if (!this.unchanged()) throw new GitTransitionDuringPass();
  }
}

export function folderBranchCheck(
  fence: Pick<LocalGitFence, 'pausedFolder'>,
  wait: { readonly holdMs?: number; readonly pollMs?: number } = {},
): FolderBranchCheck {
  const holdMs = wait.holdMs ?? SHORT_HOLD_WAIT_MS;
  const pollMs = wait.pollMs ?? GIT_FENCE_POLL_MS;
  return {
    now() {
      const paused = fence.pausedFolder();
      return paused === undefined || paused.hold.clearsByItself ? undefined : paused.hold;
    },
    heldNow() {
      return fence.pausedFolder()?.hold;
    },
    async settled() {
      const deadline = Date.now() + holdMs;
      for (;;) {
        const paused = fence.pausedFolder();
        if (paused === undefined) return undefined;
        if (!paused.hold.clearsByItself || Date.now() >= deadline) return paused.hold;
        await sleep(pollMs);
      }
    },
  };
}

export function branchLockStore(
  transact: <T>(body: (tx: BrainTransaction) => Synchronous<T>) => Promise<T>,
  bindingId: string,
): BranchLockStore {
  return {
    load: () =>
      transact(
        (tx) =>
          tx.query<{ lock_json: string }>(
            'SELECT lock_json FROM local_branch_locks WHERE binding_id = ?',
            [bindingId],
          ).rows[0]?.lock_json,
      ),
    save: (serialized) =>
      transact((tx) => {
        tx.query(
          `INSERT INTO local_branch_locks (binding_id, lock_json) VALUES (?, ?)
          ON CONFLICT (binding_id) DO UPDATE SET lock_json = excluded.lock_json`,
          [bindingId, serialized],
        );
      }),
  };
}
