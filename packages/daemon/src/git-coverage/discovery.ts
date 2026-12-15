import { type Dirent, lstatSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { directoryIdentity, type FsIdentity, sameFsIdentity } from '../fs-identity.ts';
import {
  type GitReadContext,
  type GitReadRequest,
  type GitReadResult,
  resolveTrustedGit,
  runGitRead,
  type TrustedGit,
  type TrustedGitResolution,
} from './git-read.ts';
import { isGitBranchRef } from './policy.ts';
import { isStrictlyWithin, normalizeDeclaredPath, posixRelative } from './relative-paths.ts';

interface GitCoverageLimits {
  readonly maxDirectories: number;
  readonly maxDepth: number;
  readonly maxRepositories: number;
  readonly maxAncestors: number;
  readonly commandTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly totalTimeoutMs: number;
}

const DEFAULT_GIT_COVERAGE_LIMITS: GitCoverageLimits = {
  maxDirectories: 25_000,
  maxDepth: 128,
  maxRepositories: 256,
  maxAncestors: 64,
  commandTimeoutMs: 15_000,
  maxOutputBytes: 64 * 1024 * 1024,
  totalTimeoutMs: 120_000,
};

type GitResolutionSource = TrustedGitResolution | (() => Promise<TrustedGitResolution>);

export interface DiscoverGitCoverageOptions {
  readonly git?: GitResolutionSource;
  readonly isDirExcluded?: (relDir: string) => boolean;
  readonly limits?: Partial<GitCoverageLimits>;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

type GitHeadUnreadableReason =
  | 'non-branch-symbolic-ref'
  | 'ref-not-commit'
  | 'unsafe-ownership'
  | 'git-error'
  | 'limit-exceeded';

export type GitHeadState =
  | { readonly kind: 'branch'; readonly ref: string; readonly resolved: boolean }
  | { readonly kind: 'detached' }
  | {
      readonly kind: 'unreadable';
      readonly reason: GitHeadUnreadableReason;
      readonly detail: string | null;
    };

export interface GitRepositoryIdentity {
  readonly worktreeRoot: FsIdentity;
  readonly gitDir: FsIdentity;
  readonly commonDir: FsIdentity;
}

type GitAssociationRelation = 'enclosing' | 'root' | 'child';

export type GitWorktreeLayout = 'main' | 'linked-worktree';

export type GitRefStorage = 'files' | 'reftable';

export interface GitCoverageAssociation {
  readonly coverageRoot: string;
  readonly relation: GitAssociationRelation;
  readonly layout: GitWorktreeLayout;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly identity: GitRepositoryIdentity;
  readonly refStorage: GitRefStorage;
  readonly head: GitHeadState;
  readonly localBranches: readonly string[];
}

type GitSubmoduleState = 'initialized' | 'uninitialized' | 'ambiguous';

export interface GitSubmoduleFinding {
  readonly path: string;
  readonly containsRoot: boolean;
  readonly parentWorktreeRoot: string;
  readonly parentGitDir: string;
  readonly pathInParent: string;
  readonly state: GitSubmoduleState;
  readonly indexGitlink: boolean;
  readonly treeGitlink: boolean;
  readonly declared: boolean;
}

export type GitCoverageIssueReason =
  | 'git-unavailable'
  | 'root-unavailable'
  | 'directory-unreadable'
  | 'changed-during-scan'
  | 'metadata-unreadable'
  | 'metadata-malformed'
  | 'unsafe-ownership'
  | 'git-error'
  | 'limit-exceeded'
  | 'submodule-metadata-disagreement'
  | 'aborted';

export interface GitCoverageIssue {
  readonly reason: GitCoverageIssueReason;
  readonly absPath: string | null;
  readonly detail: string | null;
}

export interface GitCoverageDiscovery {
  readonly rootPath: string;
  readonly complete: boolean;
  readonly issues: readonly GitCoverageIssue[];
  readonly associations: readonly GitCoverageAssociation[];
  readonly submodules: readonly GitSubmoduleFinding[];
  readonly excludedDirectories: readonly string[];
}

class DiscoveryHalted extends Error {}

interface Located {
  readonly toplevel: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

type LocateOutcome =
  | { readonly kind: 'repo'; readonly located: Located }
  | { readonly kind: 'not-repo'; readonly detail: string }
  | { readonly kind: 'failed' };

interface GitlinkEvidence {
  index: boolean;
  tree: boolean;
}

interface RepoContext {
  readonly located: Located;
  readonly gitlinks: ReadonlyMap<string, GitlinkEvidence>;
  readonly declarations: ReadonlySet<string>;
  readonly metadataComplete: boolean;
}

type FindingPlacement =
  | { readonly kind: 'inside'; readonly bindingRel: string }
  | { readonly kind: 'enclosing'; readonly prefix: string }
  | { readonly kind: 'superproject'; readonly target: string };

type EntryProbe =
  | { readonly kind: 'present'; readonly isFile: boolean; readonly isSymbolicLink: boolean }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly code: string };

const GITLINK_MODE = '160000';
const DUBIOUS_OWNERSHIP = /dubious ownership/i;
const GIT_FATAL_EXIT = 128;

class DiscoveryRun {
  readonly issues: GitCoverageIssue[] = [];
  readonly limits: GitCoverageLimits;
  readonly isDirExcluded: (relDir: string) => boolean;
  readonly gitSource: GitResolutionSource | undefined;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #signal: AbortSignal | undefined;
  #git: TrustedGit | null = null;

  constructor(options: DiscoverGitCoverageOptions) {
    this.limits = { ...DEFAULT_GIT_COVERAGE_LIMITS, ...options.limits };
    this.isDirExcluded = options.isDirExcluded ?? (() => false);
    this.gitSource = options.git;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    this.#signal = options.signal;
  }

  set git(git: TrustedGit) {
    this.#git = git;
  }

  issue(reason: GitCoverageIssueReason, absPath: string | null, detail: string | null): void {
    this.issues.push({ reason, absPath, detail });
  }

  halt(reason: GitCoverageIssueReason, absPath: string | null, detail: string | null): never {
    this.issue(reason, absPath, detail);
    throw new DiscoveryHalted(reason);
  }

  checkBudget(): void {
    if (this.#signal?.aborted) this.halt('aborted', null, null);
    if (this.#now() - this.#startedAt > this.limits.totalTimeoutMs) {
      this.halt('limit-exceeded', null, 'total discovery deadline');
    }
  }

  async read(
    request: GitReadRequest,
    context: Omit<GitReadContext, 'signal'> = {},
  ): Promise<GitReadResult> {
    this.checkBudget();
    const git = this.#git;
    if (git === null) return { kind: 'spawn-failed', code: 'NO_TRUSTED_GIT' };
    const remaining = this.limits.totalTimeoutMs - (this.#now() - this.#startedAt);
    const result = await runGitRead(
      git,
      request,
      {
        timeoutMs: Math.max(1, Math.min(this.limits.commandTimeoutMs, remaining)),
        maxOutputBytes: this.limits.maxOutputBytes,
      },
      { ...context, ...(this.#signal === undefined ? {} : { signal: this.#signal }) },
    );
    if (result.kind === 'aborted') this.halt('aborted', null, null);
    return result;
  }

  readFailure(result: GitReadResult, absPath: string, what: string): void {
    switch (result.kind) {
      case 'limit':
        this.issue('limit-exceeded', absPath, `${what}: ${result.limit}`);
        return;
      case 'exited':
        if (DUBIOUS_OWNERSHIP.test(result.stderr)) {
          this.issue('unsafe-ownership', absPath, firstLine(result.stderr));
          return;
        }
        this.issue(
          'git-error',
          absPath,
          `${what}: exit ${result.code}: ${firstLine(result.stderr)}`,
        );
        return;
      case 'spawn-failed':
        this.issue('git-error', absPath, `${what}: ${result.code}`);
        return;
      case 'invalid-request':
        this.issue('git-error', absPath, `${what}: ${result.detail}`);
        return;
      case 'aborted':
        this.halt('aborted', absPath, null);
    }
  }
}

export async function discoverGitCoverage(
  rootAbs: string,
  options: DiscoverGitCoverageOptions = {},
): Promise<GitCoverageDiscovery> {
  const run = new DiscoveryRun(options);
  const associations: GitCoverageAssociation[] = [];
  const submodules: GitSubmoduleFinding[] = [];
  const excludedDirectories: string[] = [];
  let rootPath = resolve(rootAbs);

  try {
    const root = await canonicalDirectory(rootPath);
    if (root === null) {
      run.issue('root-unavailable', rootPath, null);
    } else {
      rootPath = root;
      await discoverUnder(run, root, associations, submodules, excludedDirectories);
    }
  } catch (error) {
    if (!(error instanceof DiscoveryHalted)) throw error;
  }

  associations.sort((a, b) => compareText(a.coverageRoot, b.coverageRoot));
  submodules.sort((a, b) => compareText(a.path, b.path));
  return {
    rootPath,
    complete: run.issues.length === 0,
    issues: run.issues,
    associations,
    submodules,
    excludedDirectories,
  };
}

async function discoverUnder(
  run: DiscoveryRun,
  root: string,
  associations: GitCoverageAssociation[],
  submodules: GitSubmoduleFinding[],
  excludedDirectories: string[],
): Promise<void> {
  const holders = await gitEntryHolders(run, root);
  const candidates = await walkIncluded(run, root, excludedDirectories);
  if (holders.length === 0 && candidates.length === 0) return;

  const resolution = await obtainGit(run);
  if (resolution.kind !== 'available') {
    const detail =
      resolution.detail === null ? resolution.reason : `${resolution.reason}: ${resolution.detail}`;
    run.issue('git-unavailable', null, detail);
    return;
  }
  run.git = resolution.git;

  const contexts: RepoContext[] = [];
  if (holders.length > 0) {
    await resolveEnclosing(run, root, holders, contexts, associations, submodules);
  }
  for (const candidate of candidates) {
    if (contexts.length >= run.limits.maxRepositories) {
      run.halt('limit-exceeded', join(root, candidate), 'repository count');
    }
    await resolveChild(run, root, candidate, contexts, associations, submodules);
  }
}

async function obtainGit(run: DiscoveryRun): Promise<TrustedGitResolution> {
  run.checkBudget();
  const source = run.gitSource;
  if (source === undefined) return resolveTrustedGit();
  return typeof source === 'function' ? source() : source;
}

async function resolveEnclosing(
  run: DiscoveryRun,
  root: string,
  holders: readonly string[],
  contexts: RepoContext[],
  associations: GitCoverageAssociation[],
  submodules: GitSubmoduleFinding[],
): Promise<void> {
  const nearest = holders[0];
  if (nearest === undefined) return;
  const outcome = await locate(run, root, { acrossFilesystems: true });
  if (outcome.kind === 'failed') return;
  if (outcome.kind === 'not-repo') {
    run.issue('metadata-malformed', join(nearest, '.git'), outcome.detail);
    return;
  }
  if (!sameDirectory(outcome.located.toplevel, nearest)) {
    run.issue(
      'metadata-malformed',
      join(nearest, '.git'),
      `git resolves ${root} to ${outcome.located.toplevel}`,
    );
    return;
  }
  const located: Located = { ...outcome.located, toplevel: nearest };

  const prefix = posixRelative(located.toplevel, root);
  const head = await readHead(run, located.toplevel);
  const context = await buildContext(
    run,
    located,
    head,
    prefix === '' ? ['.'] : [prefix],
    properAncestors(prefix),
  );
  contexts.push(context);
  collectFindings(run, context, { kind: 'enclosing', prefix }, submodules);

  const above = holders[1];
  if (above !== undefined) await inspectSuperproject(run, located, above, submodules);

  const association = await associationFor(
    run,
    located,
    head,
    prefix === '' ? 'root' : 'enclosing',
    '',
  );
  if (association !== null) associations.push(association);
}

async function inspectSuperproject(
  run: DiscoveryRun,
  enclosing: Located,
  holder: string,
  submodules: GitSubmoduleFinding[],
): Promise<void> {
  const outcome = await locate(run, dirname(enclosing.toplevel), { acrossFilesystems: true });
  if (outcome.kind === 'failed') return;
  if (outcome.kind === 'not-repo') {
    run.issue('metadata-malformed', join(holder, '.git'), outcome.detail);
    return;
  }
  if (!sameDirectory(outcome.located.toplevel, holder)) {
    run.issue(
      'metadata-malformed',
      join(holder, '.git'),
      `git resolves the parent of ${enclosing.toplevel} to ${outcome.located.toplevel}`,
    );
    return;
  }
  const located: Located = { ...outcome.located, toplevel: holder };
  const target = posixRelative(located.toplevel, enclosing.toplevel);
  const head = await readHead(run, located.toplevel);
  const context = await buildContext(run, located, head, [], [...properAncestors(target), target]);
  collectFindings(run, context, { kind: 'superproject', target }, submodules);
}

async function resolveChild(
  run: DiscoveryRun,
  root: string,
  candidate: string,
  contexts: RepoContext[],
  associations: GitCoverageAssociation[],
  submodules: GitSubmoduleFinding[],
): Promise<void> {
  const abs = join(root, ...candidate.split('/'));
  const parent = governingContext(contexts, abs);
  let isSubmodule = false;
  if (parent !== null) {
    const inParent = posixRelative(parent.located.toplevel, abs);
    isSubmodule = parent.gitlinks.has(inParent) || parent.declarations.has(inParent);
    if (!parent.metadataComplete) {
      run.issue('metadata-unreadable', abs, `cannot classify against ${parent.located.toplevel}`);
      return;
    }
  }

  const outcome = await locate(run, abs, { ceiling: dirname(abs) });
  if (outcome.kind === 'failed') return;
  if (outcome.kind === 'not-repo') {
    if (!isSubmodule) run.issue('metadata-malformed', join(abs, '.git'), outcome.detail);
    return;
  }
  if (!sameDirectory(outcome.located.toplevel, abs)) {
    run.issue(
      'metadata-malformed',
      join(abs, '.git'),
      `git resolves ${abs} to ${outcome.located.toplevel}`,
    );
    return;
  }
  const located: Located = { ...outcome.located, toplevel: abs };

  const head = await readHead(run, located.toplevel);
  const context = await buildContext(run, located, head, ['.'], []);
  contexts.push(context);
  collectFindings(run, context, { kind: 'inside', bindingRel: candidate }, submodules);
  if (isSubmodule) return;

  const association = await associationFor(run, located, head, 'child', candidate);
  if (association !== null) associations.push(association);
}

function governingContext(contexts: readonly RepoContext[], abs: string): RepoContext | null {
  let best: RepoContext | null = null;
  for (const context of contexts) {
    if (!isStrictlyWithin(abs, context.located.toplevel)) continue;
    if (best === null || context.located.toplevel.length > best.located.toplevel.length) {
      best = context;
    }
  }
  return best;
}

async function associationFor(
  run: DiscoveryRun,
  located: Located,
  head: GitHeadState,
  relation: GitAssociationRelation,
  coverageRoot: string,
): Promise<GitCoverageAssociation | null> {
  const worktreeRoot = directoryIdentity(located.toplevel);
  const gitDir = directoryIdentity(located.gitDir);
  const commonDir = directoryIdentity(located.commonDir);
  if (worktreeRoot === null || gitDir === null || commonDir === null) {
    run.issue('metadata-unreadable', located.gitDir, 'repository directory identity unavailable');
    return null;
  }
  const localBranches = await readLocalBranches(run, located.toplevel);
  if (localBranches === null) return null;
  const refStorage: GitRefStorage = (await isDirectoryPath(join(located.commonDir, 'reftable')))
    ? 'reftable'
    : 'files';
  return {
    coverageRoot,
    relation,
    layout: located.gitDir === located.commonDir ? 'main' : 'linked-worktree',
    worktreeRoot: located.toplevel,
    gitDir: located.gitDir,
    commonDir: located.commonDir,
    identity: { worktreeRoot, gitDir, commonDir },
    refStorage,
    head,
    localBranches,
  };
}

async function buildContext(
  run: DiscoveryRun,
  located: Located,
  head: GitHeadState,
  scanPaths: readonly string[],
  exactPaths: readonly string[],
): Promise<RepoContext> {
  const dir = located.toplevel;
  const hasCommit = headHasCommit(head);
  let complete = true;
  if (head.kind === 'unreadable') {
    run.issue('metadata-unreadable', join(located.gitDir, 'HEAD'), head.detail ?? head.reason);
    complete = false;
  }
  const gitlinks = new Map<string, GitlinkEvidence>();
  const mark = (path: string, source: keyof GitlinkEvidence): void => {
    const existing = gitlinks.get(path) ?? { index: false, tree: false };
    existing[source] = true;
    gitlinks.set(path, existing);
  };

  if (scanPaths.length > 0) {
    const index = await readIndexGitlinks(run, dir, scanPaths);
    if (index === null) complete = false;
    else for (const path of index) mark(path, 'index');
    if (hasCommit) {
      const tree = await readTreeGitlinks(run, dir, scanPaths);
      if (tree === null) complete = false;
      else for (const path of tree) mark(path, 'tree');
    }
  }
  for (const path of exactPaths) {
    const exact = await readExactGitlink(run, dir, path, hasCommit);
    if (exact === null) {
      complete = false;
      continue;
    }
    if (exact.index) mark(path, 'index');
    if (exact.tree) mark(path, 'tree');
  }

  const declarations = await readDeclarations(run, dir, hasCommit);
  if (declarations === null) complete = false;
  return {
    located,
    gitlinks,
    declarations: declarations ?? new Set(),
    metadataComplete: complete,
  };
}

function collectFindings(
  run: DiscoveryRun,
  context: RepoContext,
  placement: FindingPlacement,
  submodules: GitSubmoduleFinding[],
): void {
  const paths = new Set<string>([...context.gitlinks.keys(), ...context.declarations]);
  for (const pathInParent of [...paths].sort(compareText)) {
    const placed = placeFinding(placement, pathInParent);
    if (placed === null) continue;
    if (!placed.containsRoot && isPathExcluded(run, placed.path)) continue;
    const evidence = context.gitlinks.get(pathInParent);
    const declared = context.declarations.has(pathInParent);
    const absPath = join(context.located.toplevel, ...pathInParent.split('/'));
    if (evidence !== undefined && !declared) {
      run.issue(
        'submodule-metadata-disagreement',
        absPath,
        'gitlink without a .gitmodules declaration',
      );
      continue;
    }
    submodules.push({
      path: placed.path,
      containsRoot: placed.containsRoot,
      parentWorktreeRoot: context.located.toplevel,
      parentGitDir: context.located.gitDir,
      pathInParent,
      state:
        evidence === undefined
          ? 'ambiguous'
          : hasGitEntrySync(absPath)
            ? 'initialized'
            : 'uninitialized',
      indexGitlink: evidence?.index ?? false,
      treeGitlink: evidence?.tree ?? false,
      declared,
    });
  }
}

function placeFinding(
  placement: FindingPlacement,
  pathInParent: string,
): { readonly path: string; readonly containsRoot: boolean } | null {
  switch (placement.kind) {
    case 'inside':
      return {
        path:
          placement.bindingRel === '' ? pathInParent : `${placement.bindingRel}/${pathInParent}`,
        containsRoot: false,
      };
    case 'enclosing': {
      const { prefix } = placement;
      if (prefix === '') return { path: pathInParent, containsRoot: false };
      if (pathInParent === prefix || prefix.startsWith(`${pathInParent}/`)) {
        return { path: '', containsRoot: true };
      }
      if (pathInParent.startsWith(`${prefix}/`)) {
        return { path: pathInParent.slice(prefix.length + 1), containsRoot: false };
      }
      return null;
    }
    case 'superproject': {
      const { target } = placement;
      if (pathInParent === target || target.startsWith(`${pathInParent}/`)) {
        return { path: '', containsRoot: true };
      }
      return null;
    }
  }
}

function isPathExcluded(run: DiscoveryRun, bindingPath: string): boolean {
  if (bindingPath === '') return false;
  const segments = bindingPath.split('/');
  for (let length = 1; length <= segments.length; length++) {
    if (run.isDirExcluded(segments.slice(0, length).join('/'))) return true;
  }
  return false;
}

async function locate(
  run: DiscoveryRun,
  dir: string,
  context: { readonly ceiling?: string; readonly acrossFilesystems?: boolean },
): Promise<LocateOutcome> {
  const result = await run.read({ kind: 'locate', dir }, context);
  if (
    result.kind === 'exited' &&
    result.code === GIT_FATAL_EXIT &&
    !DUBIOUS_OWNERSHIP.test(result.stderr)
  ) {
    return { kind: 'not-repo', detail: firstLine(result.stderr) };
  }
  if (result.kind !== 'exited' || result.code !== 0) {
    run.readFailure(result, dir, 'locate repository');
    return { kind: 'failed' };
  }
  const lines = result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '');
  const [toplevel, gitDir, commonDir] = lines;
  if (
    lines.length !== 3 ||
    toplevel === undefined ||
    gitDir === undefined ||
    commonDir === undefined
  ) {
    run.issue('git-error', dir, 'unexpected rev-parse output');
    return { kind: 'failed' };
  }
  const canonical = await Promise.all(
    [toplevel, gitDir, commonDir].map((path) => canonicalDirectory(path)),
  );
  const [top, git, common] = canonical;
  if (top == null || git == null || common == null) {
    run.issue('metadata-unreadable', dir, 'repository directories could not be canonicalized');
    return { kind: 'failed' };
  }
  return { kind: 'repo', located: { toplevel: top, gitDir: git, commonDir: common } };
}

async function readHead(run: DiscoveryRun, dir: string): Promise<GitHeadState> {
  const symbolic = await run.read({ kind: 'head-symref', dir });
  if (symbolic.kind === 'exited' && symbolic.code === 1) return { kind: 'detached' };
  if (symbolic.kind !== 'exited' || symbolic.code !== 0) return unreadableHead(symbolic);
  const ref = symbolic.stdout.toString('utf8').trim();
  if (!isGitBranchRef(ref)) {
    return { kind: 'unreadable', reason: 'non-branch-symbolic-ref', detail: ref };
  }
  const peeled = await run.read({ kind: 'verify-ref', dir, ref, peel: 'commit' });
  if (peeled.kind === 'exited' && peeled.code === 0) return { kind: 'branch', ref, resolved: true };
  if (peeled.kind !== 'exited' || peeled.code !== 1) return unreadableHead(peeled);
  const raw = await run.read({ kind: 'verify-ref', dir, ref, peel: 'none' });
  if (raw.kind === 'exited' && raw.code === 1) return { kind: 'branch', ref, resolved: false };
  if (raw.kind === 'exited' && raw.code === 0) {
    return { kind: 'unreadable', reason: 'ref-not-commit', detail: ref };
  }
  return unreadableHead(raw);
}

function unreadableHead(result: GitReadResult): GitHeadState {
  if (result.kind === 'limit') {
    return { kind: 'unreadable', reason: 'limit-exceeded', detail: result.limit };
  }
  if (result.kind === 'exited' && DUBIOUS_OWNERSHIP.test(result.stderr)) {
    return { kind: 'unreadable', reason: 'unsafe-ownership', detail: firstLine(result.stderr) };
  }
  const detail =
    result.kind === 'exited'
      ? `exit ${result.code}: ${firstLine(result.stderr)}`
      : result.kind === 'spawn-failed'
        ? result.code
        : result.kind === 'invalid-request'
          ? result.detail
          : result.kind;
  return { kind: 'unreadable', reason: 'git-error', detail };
}

function headHasCommit(head: GitHeadState): boolean {
  return head.kind === 'detached' || (head.kind === 'branch' && head.resolved);
}

async function readLocalBranches(run: DiscoveryRun, dir: string): Promise<string[] | null> {
  const result = await run.read({ kind: 'local-branches', dir });
  if (result.kind !== 'exited' || result.code !== 0) {
    run.readFailure(result, dir, 'list local branches');
    return null;
  }
  return result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.startsWith('refs/heads/'))
    .sort(compareText);
}

async function readIndexGitlinks(
  run: DiscoveryRun,
  dir: string,
  paths: readonly string[],
): Promise<string[] | null> {
  const result = await run.read({ kind: 'index-entries', dir, paths });
  if (result.kind !== 'exited' || result.code !== 0) {
    run.readFailure(result, dir, 'read index gitlinks');
    return null;
  }
  const gitlinks: string[] = [];
  for (const record of nulRecords(result.stdout)) {
    const tab = record.indexOf('\t');
    if (tab === -1) {
      run.issue('git-error', dir, 'unexpected ls-files record');
      return null;
    }
    const [mode] = record.slice(0, tab).split(' ');
    if (mode === GITLINK_MODE) gitlinks.push(record.slice(tab + 1));
  }
  return gitlinks;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly path: string;
}

async function readTreeEntries(
  run: DiscoveryRun,
  dir: string,
  paths: readonly string[],
  recursive: boolean,
): Promise<TreeEntry[] | null> {
  const result = await run.read({ kind: 'tree-entries', dir, paths, recursive });
  if (result.kind !== 'exited' || result.code !== 0) {
    run.readFailure(result, dir, 'read HEAD tree');
    return null;
  }
  const entries: TreeEntry[] = [];
  for (const record of nulRecords(result.stdout)) {
    const tab = record.indexOf('\t');
    const [mode, type, oid] = tab === -1 ? [] : record.slice(0, tab).split(' ');
    if (mode === undefined || type === undefined || oid === undefined) {
      run.issue('git-error', dir, 'unexpected ls-tree record');
      return null;
    }
    entries.push({ mode, type, oid, path: record.slice(tab + 1) });
  }
  return entries;
}

async function readTreeGitlinks(
  run: DiscoveryRun,
  dir: string,
  paths: readonly string[],
): Promise<string[] | null> {
  const entries = await readTreeEntries(run, dir, paths, true);
  if (entries === null) return null;
  return entries.filter((entry) => entry.mode === GITLINK_MODE).map((entry) => entry.path);
}

async function readExactGitlink(
  run: DiscoveryRun,
  dir: string,
  path: string,
  hasCommit: boolean,
): Promise<GitlinkEvidence | null> {
  const evidence: GitlinkEvidence = { index: false, tree: false };
  const verified = await run.read({ kind: 'verify-index-path', dir, path });
  if (verified.kind === 'exited' && verified.code === 0) {
    const entries = await readIndexGitlinks(run, dir, [path]);
    if (entries === null) return null;
    evidence.index = entries.includes(path);
  } else if (verified.kind !== 'exited' || verified.code !== 1) {
    run.readFailure(verified, dir, 'read index entry');
    return null;
  }
  if (hasCommit) {
    const entries = await readTreeEntries(run, dir, [path], false);
    if (entries === null) return null;
    evidence.tree = entries.some((entry) => entry.path === path && entry.mode === GITLINK_MODE);
  }
  return evidence;
}

async function readDeclarations(
  run: DiscoveryRun,
  dir: string,
  hasCommit: boolean,
): Promise<Set<string> | null> {
  const declared = new Set<string>();
  const file = join(dir, '.gitmodules');
  const probe = await probeEntry(file);
  if (probe.kind === 'error') {
    run.issue('metadata-unreadable', file, probe.code);
    return null;
  }
  if (probe.kind === 'present') {
    if (probe.isSymbolicLink || !probe.isFile) {
      run.issue('metadata-malformed', file, '.gitmodules is not a regular file');
      return null;
    }
    const fromFile = await readDeclarationQuery(run, { kind: 'gitmodules-file', dir, file }, file);
    if (fromFile === null) return null;
    for (const path of fromFile) declared.add(path);
  }
  if (!hasCommit) return declared;

  const entries = await readTreeEntries(run, dir, ['.gitmodules'], false);
  if (entries === null) return null;
  const blob = entries.find((entry) => entry.path === '.gitmodules');
  if (blob === undefined) return declared;
  if (blob.type !== 'blob' || blob.mode === '120000') {
    run.issue('metadata-malformed', file, 'committed .gitmodules is not a regular file');
    return null;
  }
  const fromBlob = await readDeclarationQuery(
    run,
    { kind: 'gitmodules-blob', dir, oid: blob.oid },
    file,
  );
  if (fromBlob === null) return null;
  for (const path of fromBlob) declared.add(path);
  return declared;
}

async function readDeclarationQuery(
  run: DiscoveryRun,
  request: GitReadRequest,
  file: string,
): Promise<string[] | null> {
  const result = await run.read(request);
  if (result.kind === 'exited' && result.code === 1) return [];
  if (result.kind === 'exited' && result.code !== 0) {
    run.issue('metadata-malformed', file, firstLine(result.stderr));
    return null;
  }
  if (result.kind !== 'exited') {
    run.readFailure(result, file, 'read .gitmodules');
    return null;
  }
  const paths: string[] = [];
  for (const record of nulRecords(result.stdout)) {
    const newline = record.indexOf('\n');
    const value = newline === -1 ? '' : normalizeDeclaredPath(record.slice(newline + 1));
    if (value === null || value === '') {
      run.issue('metadata-malformed', file, `unusable submodule path in ${record.split('\n')[0]}`);
      return null;
    }
    paths.push(value);
  }
  return paths;
}

async function gitEntryHolders(run: DiscoveryRun, root: string): Promise<string[]> {
  const holders: string[] = [];
  let cursor = root;
  for (let level = 0; level <= run.limits.maxAncestors; level++) {
    run.checkBudget();
    const entry = join(cursor, '.git');
    const probe = await probeEntry(entry);
    if (probe.kind === 'present') holders.push(cursor);
    else if (probe.kind === 'error') run.issue('metadata-unreadable', entry, probe.code);
    const parent = dirname(cursor);
    if (parent === cursor) return holders;
    cursor = parent;
  }
  run.issue('limit-exceeded', cursor, 'ancestor depth');
  return holders;
}

async function walkIncluded(
  run: DiscoveryRun,
  root: string,
  excludedDirectories: string[],
): Promise<string[]> {
  const candidates: string[] = [];
  let visited = 0;

  const visit = async (rel: string, depth: number): Promise<void> => {
    run.checkBudget();
    const abs = rel === '' ? root : join(root, ...rel.split('/'));
    visited++;
    if (visited > run.limits.maxDirectories) run.halt('limit-exceeded', abs, 'directory count');

    let entries: Dirent[];
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      run.issue(
        code === 'ENOENT' || code === 'ENOTDIR' ? 'changed-during-scan' : 'directory-unreadable',
        abs,
        code,
      );
      return;
    }
    entries.sort((a, b) => compareText(a.name, b.name));

    if (rel !== '' && entries.some((entry) => isGitEntryName(entry.name))) {
      const probe = await probeEntry(join(abs, '.git'));
      if (probe.kind === 'present') candidates.push(rel);
      else if (probe.kind === 'error')
        run.issue('metadata-unreadable', join(abs, '.git'), probe.code);
    }
    if (rel !== '' && looksLikeGitStore(entries)) return;

    for (const entry of entries) {
      if (!entry.isDirectory() || isGitEntryName(entry.name)) continue;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (run.isDirExcluded(childRel)) {
        excludedDirectories.push(childRel);
        continue;
      }
      if (depth + 1 > run.limits.maxDepth) {
        run.issue('limit-exceeded', join(abs, entry.name), 'directory depth');
        continue;
      }
      await visit(childRel, depth + 1);
    }
  };

  await visit('', 0);
  return candidates;
}

function isGitEntryName(name: string): boolean {
  return name.toLowerCase() === '.git';
}

function looksLikeGitStore(entries: readonly Dirent[]): boolean {
  const has = (name: string, directory: boolean): boolean =>
    entries.some(
      (entry) => entry.name === name && (directory ? entry.isDirectory() : entry.isFile()),
    );
  return has('HEAD', false) && has('objects', true) && has('refs', true);
}

async function probeEntry(absPath: string): Promise<EntryProbe> {
  try {
    const info = await lstat(absPath);
    return { kind: 'present', isFile: info.isFile(), isSymbolicLink: info.isSymbolicLink() };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    return { kind: 'error', code };
  }
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  const left = directoryIdentity(a);
  const right = directoryIdentity(b);
  return left !== null && right !== null && sameFsIdentity(left, right);
}

function hasGitEntrySync(absDir: string): boolean {
  try {
    lstatSync(join(absDir, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function canonicalDirectory(path: string): Promise<string | null> {
  try {
    const canonical = await realpath(resolve(path));
    return (await stat(canonical)).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

function properAncestors(path: string): string[] {
  if (path === '') return [];
  const segments = path.split('/');
  const ancestors: string[] = [];
  for (let length = 1; length < segments.length; length++) {
    ancestors.push(segments.slice(0, length).join('/'));
  }
  return ancestors;
}

function nulRecords(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .split('\0')
    .filter((record) => record !== '');
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0];
  return line ?? '';
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
