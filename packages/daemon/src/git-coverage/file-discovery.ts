import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  branchLogMark,
  discoverGitRepository,
  GIT_BUSY_MARKERS,
  GIT_OPERATION_MARKERS,
  GIT_REFTABLE_CHANGED,
  GIT_REFTABLE_LIST_LOCK,
  GIT_REFTABLE_UNREADABLE_PREFIX,
  type GitHeadResult,
  type GitRepository,
  type GitRepositoryResult,
  inspectGitRepository,
  isMissing,
  renamedBranch,
  undeterminedCause,
  withReftableRefs,
} from '@inkeep/openknowledge-core/git-repository';
import { directoryIdentity } from '../fs-identity.ts';
import type { BranchLockObservation } from './branch-lock.ts';
import type {
  GitCoverageAssociation,
  GitCoverageIssue,
  GitCoverageIssueReason,
  GitHeadState,
  GitSubmoduleFinding,
} from './discovery.ts';
import { parseGitConfig } from './git-config-syntax.ts';
import { isGitBranchRef } from './policy.ts';
import { isStrictlyWithin, normalizeDeclaredPath, posixRelative } from './relative-paths.ts';

interface Located {
  readonly repository: GitRepository;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

interface Observed {
  readonly repository: GitRepository;
  readonly head: GitHeadState;
}

interface Covering {
  readonly located: Located;
  readonly coverageRoot: string;
  readonly prefix: string;
}

class FileDiscovery {
  readonly issues: GitCoverageIssue[] = [];
  readonly associations: GitCoverageAssociation[] = [];
  readonly submodules = new Map<string, GitSubmoduleFinding>();
  readonly repositories = new Map<string, Observed>();
  readonly covering: Covering[] = [];

  issue(reason: GitCoverageIssueReason, absPath: string | null, detail: string | null): void {
    this.issues.push({ reason, absPath, detail });
  }
}

export function observeGitCoverageFromFiles(
  folder: string,
  nestedRoots: readonly string[],
): BranchLockObservation {
  const run = new FileDiscovery();
  const rootPath = realDirectory(run, folder, 'root-unavailable');
  if (rootPath !== null) {
    discoverEnclosing(run, rootPath);
    for (const coverageRoot of [...new Set(nestedRoots)].sort(compareText)) {
      discoverNested(run, rootPath, coverageRoot);
    }
    for (const covering of run.covering) collectDeclarations(run, covering);
  }

  const repository = (coverageRoot: string): GitRepository | undefined =>
    run.repositories.get(coverageRoot)?.repository;
  return {
    discovery: {
      rootPath: rootPath ?? folder,
      complete: run.issues.length === 0,
      issues: run.issues,
      associations: run.associations.sort((a, b) => compareText(a.coverageRoot, b.coverageRoot)),
      submodules: [...run.submodules.values()].sort((a, b) => compareText(a.path, b.path)),
      excludedDirectories: [],
    },
    busy: (coverageRoot) => {
      const found = run.repositories.get(coverageRoot);
      return found === undefined ? [] : busyMarkers(found);
    },
    renamedTo: (coverageRoot, lockedRef, mark) => {
      const found = repository(coverageRoot);
      return found === undefined ? { kind: 'none' } : renamedBranch(found, lockedRef, mark);
    },
    logMark: (coverageRoot, ref, previous) => {
      const found = repository(coverageRoot);
      return found === undefined ? undefined : branchLogMark(found, ref, previous);
    },
  };
}

function discoverEnclosing(run: FileDiscovery, rootPath: string): void {
  const located = locate(run, discoverGitRepository(rootPath));
  if (located === null) return;
  const prefix = posixRelative(located.worktreeRoot, rootPath);
  const superproject = locate(run, discoverGitRepository(dirname(located.worktreeRoot)));
  if (superproject !== null && isSubmoduleGitDir(located.gitDir, superproject.commonDir)) {
    addSubmodule(run, {
      path: '',
      containsRoot: true,
      parent: superproject,
      pathInParent: posixRelative(superproject.worktreeRoot, located.worktreeRoot),
      declared: false,
      initialized: true,
    });
  }
  run.covering.push({ located, coverageRoot: '', prefix });
  addAssociation(run, located, prefix === '' ? 'root' : 'enclosing', '');
}

function discoverNested(run: FileDiscovery, rootPath: string, coverageRoot: string): void {
  const abs = join(rootPath, ...coverageRoot.split('/'));
  const located = locate(run, inspectGitRepository(abs));
  if (located === null) return;
  const parent = governing(run, abs);
  if (parent !== null && isSubmoduleGitDir(located.gitDir, parent.located.commonDir)) {
    addSubmodule(run, {
      path: coverageRoot,
      containsRoot: false,
      parent: parent.located,
      pathInParent: posixRelative(parent.located.worktreeRoot, abs),
      declared: false,
      initialized: true,
    });
    return;
  }
  run.covering.push({ located, coverageRoot, prefix: '' });
  addAssociation(run, located, 'child', coverageRoot);
}

function locate(run: FileDiscovery, result: GitRepositoryResult): Located | null {
  switch (result.kind) {
    case 'absent':
      return null;
    case 'inaccessible':
      run.issue('metadata-unreadable', result.gitPath, errorCode(result.cause));
      return null;
    case 'malformed-pointer':
      notePointerIssue(run, result.gitPath, result.target, result.cause);
      return null;
    case 'repository':
      return locateRepository(run, result.repository);
    default:
      return assertNeverRepository(result);
  }
}

function notePointerIssue(run: FileDiscovery, gitPath: string, target: string, cause: unknown) {
  if (cause === undefined) {
    run.issue('metadata-malformed', gitPath, `gitdir ${target}`);
  } else if (target === '') {
    run.issue('metadata-unreadable', gitPath, errorCode(cause));
  } else if (isMissing(cause)) {
    run.issue('metadata-malformed', gitPath, `gitdir ${target} ${errorCode(cause)}`);
  } else {
    run.issue('metadata-unreadable', gitPath, `gitdir ${target} ${errorCode(cause)}`);
  }
}

function locateRepository(run: FileDiscovery, found: GitRepository): Located | null {
  const repository = withReftableRefs(found);
  const commonDir = repository.readCommonDir();
  if (commonDir.kind === 'unreadable') {
    run.issue('metadata-unreadable', repository.gitDir, errorCode(commonDir.cause));
    return null;
  }
  const worktreeRoot = realDirectory(run, repository.projectRoot, 'metadata-unreadable');
  if (worktreeRoot === null) return null;
  const gitDir = realDirectory(run, repository.gitDir, 'metadata-unreadable');
  if (gitDir === null) return null;
  const common = realDirectory(run, commonDir.path, 'metadata-unreadable');
  if (common === null) return null;
  return { repository, worktreeRoot, gitDir, commonDir: common };
}

function addAssociation(
  run: FileDiscovery,
  located: Located,
  relation: GitCoverageAssociation['relation'],
  coverageRoot: string,
): void {
  const { repository, worktreeRoot, gitDir, commonDir } = located;
  const identity = {
    worktreeRoot: directoryIdentity(worktreeRoot),
    gitDir: directoryIdentity(gitDir),
    commonDir: directoryIdentity(commonDir),
  };
  if (identity.worktreeRoot === null || identity.gitDir === null || identity.commonDir === null) {
    run.issue('metadata-unreadable', gitDir, 'repository directory identity unavailable');
    return;
  }
  const head = readHeadState(repository);
  if (head.kind === 'unreadable') {
    const noHead = head.reason === 'non-branch-symbolic-ref';
    const reason = head.reason === 'git-error' ? 'metadata-unreadable' : 'metadata-malformed';
    run.issue(reason, join(gitDir, 'HEAD'), head.detail);
    if (noHead) return;
  }
  run.repositories.set(coverageRoot, { repository, head });
  run.associations.push({
    coverageRoot,
    relation,
    layout: gitDir === commonDir ? 'main' : 'linked-worktree',
    worktreeRoot,
    gitDir,
    commonDir,
    identity: {
      worktreeRoot: identity.worktreeRoot,
      gitDir: identity.gitDir,
      commonDir: identity.commonDir,
    },
    refStorage: isDirectory(join(commonDir, 'reftable')) ? 'reftable' : 'files',
    head,
    localBranches: [],
  });
}

function readHeadState(repository: GitRepository): GitHeadState {
  const head = repository.readHead();
  if (head.kind !== 'branch') return headWithoutBranch(head);
  if (!isGitBranchRef(head.ref))
    return { kind: 'unreadable', reason: 'non-branch-symbolic-ref', detail: head.ref };
  const ref = repository.readRef(head.ref);
  switch (ref.kind) {
    case 'present':
      return ref.value.kind === 'oid'
        ? { kind: 'branch', ref: head.ref, resolved: true }
        : { kind: 'unreadable', reason: 'ref-not-commit', detail: head.ref };
    case 'absent':
      return { kind: 'branch', ref: head.ref, resolved: false };
    case 'invalid':
    case 'malformed':
      return { kind: 'unreadable', reason: 'ref-not-commit', detail: head.ref };
    case 'unreadable':
      return { kind: 'unreadable', reason: 'git-error', detail: errorCode(ref.cause) };
  }
}

function headWithoutBranch(
  head: Exclude<GitHeadResult, { readonly kind: 'branch' }>,
): GitHeadState {
  switch (head.kind) {
    case 'detached':
      return { kind: 'detached' };
    case 'absent':
      return { kind: 'unreadable', reason: 'non-branch-symbolic-ref', detail: 'HEAD missing' };
    case 'malformed':
      return { kind: 'unreadable', reason: 'non-branch-symbolic-ref', detail: head.raw };
    case 'unreadable':
      return { kind: 'unreadable', reason: 'git-error', detail: errorCode(head.cause) };
  }
}

function busyMarkers({ repository, head }: Observed): string[] {
  const present = (dir: string, marker: string) => existsSync(join(dir, ...marker.split('/')));
  const markers = new Set<string>(
    GIT_BUSY_MARKERS.filter((marker) => present(repository.gitDir, marker)),
  );
  const commonDir = repository.readCommonDir();
  if (commonDir.kind === 'resolved' && present(commonDir.path, GIT_REFTABLE_LIST_LOCK)) {
    markers.add(GIT_REFTABLE_LIST_LOCK);
  }
  const storage = repository.refStorage?.read();
  switch (storage?.kind) {
    case undefined:
      break;
    case 'undetermined':
      if (head.kind !== 'unreadable' && storage.head.kind !== 'absent')
        markers.add(undeterminedCause(storage.head));
      break;
    case 'read':
      for (const marker of GIT_OPERATION_MARKERS) {
        if (storage.rootRefs.has(marker)) markers.add(marker);
      }
      break;
    case 'raced':
      if (head.kind !== 'unreadable') markers.add(GIT_REFTABLE_CHANGED);
      break;
    case 'failed':
      if (head.kind !== 'unreadable')
        markers.add(`${GIT_REFTABLE_UNREADABLE_PREFIX}${storage.cause}`);
      break;
    default:
      return assertNever(storage);
  }
  return [...markers];
}

function assertNever(value: never): never {
  throw new TypeError(`unhandled ref storage read: ${JSON.stringify(value)}`);
}

function assertNeverRepository(value: never): never {
  throw new TypeError(`unhandled Git repository result: ${JSON.stringify(value)}`);
}

function governing(run: FileDiscovery, abs: string): Covering | null {
  let best: Covering | null = null;
  for (const covering of run.covering) {
    const { worktreeRoot } = covering.located;
    if (!isStrictlyWithin(abs, worktreeRoot)) continue;
    if (best === null || worktreeRoot.length > best.located.worktreeRoot.length) best = covering;
  }
  return best;
}

function collectDeclarations(run: FileDiscovery, covering: Covering): void {
  const file = join(covering.located.worktreeRoot, '.gitmodules');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    if (!isMissing(cause)) run.issue('metadata-unreadable', file, errorCode(cause));
    return;
  }
  const declared = declaredPaths(text);
  if (declared === null) {
    run.issue('metadata-malformed', file, 'unparseable submodule declarations');
    return;
  }
  for (const pathInParent of declared) {
    const placed = placeDeclaration(covering, pathInParent);
    if (placed === null) continue;
    addSubmodule(run, {
      path: placed.path,
      containsRoot: placed.containsRoot,
      parent: covering.located,
      pathInParent,
      declared: true,
      initialized: existsSync(
        join(covering.located.worktreeRoot, ...pathInParent.split('/'), '.git'),
      ),
    });
  }
}

function placeDeclaration(
  covering: Covering,
  pathInParent: string,
): { readonly path: string; readonly containsRoot: boolean } | null {
  const { prefix, coverageRoot } = covering;
  if (coverageRoot !== '') return { path: `${coverageRoot}/${pathInParent}`, containsRoot: false };
  if (prefix === '') return { path: pathInParent, containsRoot: false };
  if (pathInParent === prefix || prefix.startsWith(`${pathInParent}/`)) {
    return { path: '', containsRoot: true };
  }
  if (pathInParent.startsWith(`${prefix}/`)) {
    return { path: pathInParent.slice(prefix.length + 1), containsRoot: false };
  }
  return null;
}

const SUBMODULE_PATH_KEY = /^submodule\..*\.path$/s;

function declaredPaths(text: string): string[] | null {
  const entries = parseGitConfig(text);
  if (entries === null) return null;
  const paths: string[] = [];
  for (const { key, value } of entries) {
    if (!SUBMODULE_PATH_KEY.test(key)) continue;
    const path = value === null ? null : normalizeDeclaredPath(value);
    if (path === null) return null;
    paths.push(path);
  }
  return paths;
}

interface SubmoduleEvidence {
  readonly path: string;
  readonly containsRoot: boolean;
  readonly parent: Located;
  readonly pathInParent: string;
  readonly declared: boolean;
  readonly initialized: boolean;
}

function addSubmodule(run: FileDiscovery, evidence: SubmoduleEvidence): void {
  const existing = run.submodules.get(evidence.path);
  run.submodules.set(evidence.path, {
    path: evidence.path,
    containsRoot: evidence.containsRoot,
    parentWorktreeRoot: evidence.parent.worktreeRoot,
    parentGitDir: evidence.parent.gitDir,
    pathInParent: evidence.pathInParent,
    state: evidence.initialized || existing?.state === 'initialized' ? 'initialized' : 'ambiguous',
    indexGitlink: false,
    treeGitlink: false,
    declared: evidence.declared || (existing?.declared ?? false),
  });
}

function isSubmoduleGitDir(gitDir: string, coveringCommonDir: string): boolean {
  return isStrictlyWithin(gitDir, join(coveringCommonDir, 'modules'));
}

function realDirectory(
  run: FileDiscovery,
  path: string,
  reason: GitCoverageIssueReason,
): string | null {
  try {
    return realpathSync.native(path);
  } catch (cause) {
    run.issue(reason, path, errorCode(cause));
    return null;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function errorCode(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const { code } = cause;
    if (typeof code === 'string') return code;
  }
  return cause instanceof Error ? cause.message : 'unknown';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
