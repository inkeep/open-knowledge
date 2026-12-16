import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isObjectId } from './git/git-read.ts';
import {
  BRANCH_PREFIX,
  type GitRefValue,
  type ReftableRead,
  type ReftableReaderOptions,
  type ReftableSnapshot,
  readReftable,
} from './git-reftable.ts';
import { boundedErrnoCode } from './util/cause-code.ts';

export {
  type GitChildEnd,
  type GitReadOptions,
  type GitReadProcess,
  gitFailureCause,
  gitReadSetup,
  scrubbedGitEnvironment,
} from './git/git-child-process.ts';
export {
  type DeveloperToolShim,
  developerToolGitShim,
  fallbackPaths,
  isGitShimWithoutDeveloperTools,
  isRunnableFile,
} from './git/git-executable.ts';
export {
  type GitReadContext,
  type GitReadLimits,
  type GitReadRequest,
  type GitReadResult,
  gitInvocationPrefix,
  runGitRead,
} from './git/git-read.ts';
export type { GitRefValue, ReftableReaderOptions } from './git-reftable.ts';

const MAX_DISCOVERY_DEPTH = 64;

export type GitHeadResult =
  | { readonly kind: 'branch'; readonly branch: string; readonly ref: string }
  | { readonly kind: 'detached'; readonly oid: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'malformed'; readonly raw: string }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

export type GitRemoteUrlResult =
  | { readonly kind: 'configured'; readonly url: string }
  | { readonly kind: 'absent'; readonly reason: 'config-missing' | 'remote-missing' }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

export type GitCommonDirResult =
  | { readonly kind: 'resolved'; readonly path: string }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

export type GitRefResult =
  | {
      readonly kind: 'present';
      readonly storage: 'loose' | 'packed' | 'reftable';
      readonly value: GitRefValue;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'malformed'; readonly raw: string }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

export interface GitRepository {
  readonly kind: 'directory' | 'linked';
  readonly projectRoot: string;
  readonly projectSubPath: string;
  readonly gitPath: string;
  readonly gitDir: string;
  readCommonDir(): GitCommonDirResult;
  readHead(): GitHeadResult;
  readRemoteUrl(remote: string): GitRemoteUrlResult;
  readRef(ref: string): GitRefResult;
  readonly refStorage?: GitRefStorage;
}

type UndeterminedHead = Exclude<GitHeadResult, { readonly kind: 'branch' | 'detached' }>;

type GitRefStorageRead =
  | ReftableRead
  | { readonly kind: 'undetermined'; readonly head: UndeterminedHead };

export interface GitRefStorage {
  read(): GitRefStorageRead | undefined;
}

export type GitRepositoryResult =
  | { readonly kind: 'repository'; readonly repository: GitRepository }
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'malformed-pointer';
      readonly gitPath: string;
      readonly target: string;
      readonly cause?: unknown;
    }
  | { readonly kind: 'inaccessible'; readonly gitPath: string; readonly cause: unknown };

class LocalGitRepository implements GitRepository {
  readonly kind: 'directory' | 'linked';
  readonly projectRoot: string;
  readonly projectSubPath: string;
  readonly gitPath: string;
  readonly gitDir: string;

  private cachedCommonDir: string | undefined;

  constructor(
    kind: 'directory' | 'linked',
    worktreeRoot: string,
    subPathInWorktree: string,
    gitPath: string,
    gitDir: string,
  ) {
    this.kind = kind;
    this.projectRoot = worktreeRoot;
    this.projectSubPath = subPathInWorktree;
    this.gitPath = gitPath;
    this.gitDir = gitDir;
  }

  readCommonDir(): GitCommonDirResult {
    if (this.cachedCommonDir !== undefined) {
      return { kind: 'resolved', path: this.cachedCommonDir };
    }

    let commonDir = this.gitDir;
    try {
      const pointer = readFileSync(join(this.gitDir, 'commondir'), 'utf-8').trim();
      if (pointer.length > 0) {
        commonDir = isAbsolute(pointer) ? pointer : resolve(this.gitDir, pointer);
      }
    } catch (cause) {
      if (!isMissing(cause)) return { kind: 'unreadable', cause };
    }
    this.cachedCommonDir = commonDir;
    return { kind: 'resolved', path: commonDir };
  }

  readHead(): GitHeadResult {
    let raw: string;
    try {
      raw = readFileSync(join(this.gitDir, 'HEAD'), 'utf-8').trim();
    } catch (cause) {
      if (isMissing(cause)) return { kind: 'absent' };
      return { kind: 'unreadable', cause };
    }

    const symbolic = /^ref:[ \t]*(refs\/heads\/(.+))$/.exec(raw);
    if (symbolic?.[2]) {
      return { kind: 'branch', branch: symbolic[2], ref: symbolic[1] };
    }
    if (isObjectId(raw)) return { kind: 'detached', oid: raw };
    return { kind: 'malformed', raw };
  }

  readRemoteUrl(remote: string): GitRemoteUrlResult {
    const commonDir = this.readCommonDir();
    if (commonDir.kind === 'unreadable') return commonDir;

    let config: string;
    try {
      config = readFileSync(join(commonDir.path, 'config'), 'utf-8');
    } catch (cause) {
      if (isMissing(cause)) return { kind: 'absent', reason: 'config-missing' };
      return { kind: 'unreadable', cause };
    }

    const url = extractRemoteUrl(config, remote);
    return url === null
      ? { kind: 'absent', reason: 'remote-missing' }
      : { kind: 'configured', url };
  }

  readRef(ref: string): GitRefResult {
    if (!isSafeRef(ref)) return { kind: 'invalid' };

    const commonDir = this.readCommonDir();
    if (commonDir.kind === 'unreadable') return commonDir;

    const loosePath = resolve(commonDir.path, ref);
    const relativePath = relative(commonDir.path, loosePath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) return { kind: 'invalid' };
    try {
      const raw = readFileSync(loosePath, 'utf-8').trim();
      const value = parseRefValue(raw);
      return value === null
        ? { kind: 'malformed', raw }
        : { kind: 'present', storage: 'loose', value };
    } catch (cause) {
      if (!isMissing(cause)) return { kind: 'unreadable', cause };
    }

    let packedRefs: string;
    try {
      packedRefs = readFileSync(join(commonDir.path, 'packed-refs'), 'utf-8');
    } catch (cause) {
      if (isMissing(cause)) return { kind: 'absent' };
      return { kind: 'unreadable', cause };
    }
    for (const rawLine of packedRefs.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith('#') || line.startsWith('^')) continue;
      const fields = line.split(/\s+/);
      if (fields.length === 2 && fields[1] === ref) {
        if (!isObjectId(fields[0])) return { kind: 'malformed', raw: line };
        return {
          kind: 'present',
          storage: 'packed',
          value: { kind: 'oid', oid: fields[0] },
        };
      }
    }
    return { kind: 'absent' };
  }
}

export const GIT_INDEX_LOCK = 'index.lock';

export const GIT_HEAD_LOCK = 'HEAD.lock';

export const GIT_REFTABLE_LIST_LOCK = 'reftable/tables.list.lock';

export const GIT_OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'BISECT_LOG',
  GIT_INDEX_LOCK,
] as const;

export const GIT_BUSY_MARKERS = [
  ...GIT_OPERATION_MARKERS,
  GIT_HEAD_LOCK,
  GIT_REFTABLE_LIST_LOCK,
] as const;

export const GIT_REFTABLE_CHANGED = 'reftable-changed';

export const GIT_REFTABLE_UNREADABLE_PREFIX = 'reftable-unreadable:';

const REFTABLE_HEAD_STUB = 'refs/heads/.invalid';

function reftableHead(snapshot: ReftableSnapshot): GitHeadResult {
  return snapshot.head.kind === 'branch'
    ? {
        kind: 'branch',
        branch: snapshot.head.ref.slice(BRANCH_PREFIX.length),
        ref: snapshot.head.ref,
      }
    : snapshot.head;
}

function reftableUnreadable(read: Exclude<ReftableRead, ReftableSnapshot>): {
  readonly kind: 'unreadable';
  readonly cause: Error;
} {
  return {
    kind: 'unreadable',
    cause: new Error(read.kind === 'raced' ? GIT_REFTABLE_CHANGED : read.cause),
  };
}

export const GIT_HEAD_MALFORMED = 'head-malformed';

export const GIT_HEAD_UNREADABLE_PREFIX = 'head-unreadable:';

const GIT_ACTIVITY_MARKERS: ReadonlySet<string> = new Set([
  ...GIT_BUSY_MARKERS,
  GIT_REFTABLE_CHANGED,
]);

export function isUnreadableGitMarker(marker: string): boolean {
  return !GIT_ACTIVITY_MARKERS.has(marker);
}

export function undeterminedCause(head: UndeterminedHead): string {
  if (head.kind === 'unreadable')
    return `${GIT_HEAD_UNREADABLE_PREFIX}${boundedErrnoCode(head.cause) ?? 'unknown'}`;
  return head.kind === 'malformed' ? GIT_HEAD_MALFORMED : `head-${head.kind}`;
}

export function withReftableRefs(
  repository: GitRepository,
  options: ReftableReaderOptions = {},
): GitRepository {
  const read = (): GitRefStorageRead | undefined => {
    const head = repository.readHead();
    if (head.kind !== 'branch' && head.kind !== 'detached') return { kind: 'undetermined', head };
    if (head.kind === 'detached' || head.ref !== REFTABLE_HEAD_STUB) return undefined;
    const commonDir = repository.readCommonDir();
    if (commonDir.kind === 'unreadable')
      return {
        kind: 'failed',
        cause: `common-dir-unreadable:${boundedErrnoCode(commonDir.cause) ?? 'unknown'}`,
      };
    return readReftable(repository.gitDir, commonDir.path, options);
  };
  return {
    kind: repository.kind,
    projectRoot: repository.projectRoot,
    projectSubPath: repository.projectSubPath,
    gitPath: repository.gitPath,
    gitDir: repository.gitDir,
    readCommonDir: () => repository.readCommonDir(),
    readRemoteUrl: (remote) => repository.readRemoteUrl(remote),
    readHead: () => {
      const storage = read();
      if (storage === undefined) return repository.readHead();
      if (storage.kind === 'undetermined') return storage.head;
      return storage.kind === 'read' ? reftableHead(storage) : reftableUnreadable(storage);
    },
    readRef: (ref) => {
      const storage = read();
      if (storage === undefined) return repository.readRef(ref);
      if (storage.kind === 'undetermined')
        return { kind: 'unreadable', cause: new Error(undeterminedCause(storage.head)) };
      if (storage.kind !== 'read') return reftableUnreadable(storage);
      if (!isSafeRef(ref)) return { kind: 'invalid' };
      if (!ref.startsWith(BRANCH_PREFIX))
        return { kind: 'unreadable', cause: new Error('reftable-reader-reads-branches-only') };
      const value = storage.refs.get(ref);
      return value === undefined
        ? { kind: 'absent' }
        : { kind: 'present', storage: 'reftable', value };
    },
    refStorage: { read },
  };
}

export function headBranchLabel(
  head:
    | { readonly kind: 'branch'; readonly ref: string }
    | { readonly kind: 'detached'; readonly oid: string },
): string {
  if (head.kind === 'detached') return `detached-${head.oid.slice(0, 12)}`;
  return head.ref.startsWith(BRANCH_PREFIX) ? head.ref.slice(BRANCH_PREFIX.length) : head.ref;
}

const BRANCH_RENAME = /^Branch: renamed (refs\/heads\/\S+) to (refs\/heads\/\S+)$/;

interface BranchLogMark {
  readonly inode: bigint;
  readonly length: number;
  readonly digest: string;
}

function parseBranchLogMark(mark: string | undefined): BranchLogMark | undefined {
  const [inode, length, digest, ...rest] = mark?.split(':') ?? [];
  if (inode === undefined || length === undefined || digest === undefined || rest.length > 0)
    return undefined;
  if (!/^\d+$/.test(inode) || !/^\d+$/.test(length)) return undefined;
  return { inode: BigInt(inode), length: Number(length), digest };
}

function readBranchLog(path: string): { inode: bigint; bytes: Buffer } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const entry = fstatSync(fd, { bigint: true });
    if (!entry.isFile()) {
      const notRegular = new Error(`${path} is not a regular file`) as NodeJS.ErrnoException;
      notRegular.code = 'ENOENT';
      throw notRegular;
    }
    return { inode: entry.ino, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function digestOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function branchLogMark(
  repository: GitRepository,
  ref: string,
  previous?: string,
): string | undefined {
  if (!isSafeRef(ref)) return undefined;
  const storage = repository.refStorage?.read();
  if (storage?.kind === 'undetermined') return previous;
  if (storage !== undefined) return undefined;
  const commonDir = repository.readCommonDir();
  if (commonDir.kind === 'unreadable') return previous;
  const path = resolve(commonDir.path, 'logs', ref);
  const relativePath = relative(commonDir.path, path);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) return undefined;
  const known = parseBranchLogMark(previous);
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) return undefined;
    if (known !== undefined && stat.ino === known.inode && stat.size === BigInt(known.length))
      return previous;
    const log = readBranchLog(path);
    const length = log.bytes.lastIndexOf(0x0a) + 1;
    if (length === 0) return undefined;
    return `${log.inode}:${length}:${digestOf(log.bytes.subarray(0, length))}`;
  } catch (cause) {
    return isMissing(cause) ? undefined : previous;
  }
}

function branchLogsWithInode(logs: string, inode: bigint): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (cause) {
      if (isMissing(cause)) return;
      throw cause;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        let foundInode: bigint;
        try {
          foundInode = lstatSync(path, { bigint: true }).ino;
        } catch (cause) {
          if (isMissing(cause)) continue;
          throw cause;
        }
        if (foundInode === inode) found.push(path);
      }
    }
  };
  walk(logs);
  return found;
}

export type BranchRename =
  | { readonly kind: 'renamed'; readonly ref: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown'; readonly cause: string };

const NO_RENAME: BranchRename = { kind: 'none' };

function unknownRename(cause: string): BranchRename {
  return { kind: 'unknown', cause };
}

function refUnknown(result: GitRefResult): string | undefined {
  if (result.kind === 'unreadable')
    return `ref-unreadable:${boundedErrnoCode(result.cause) ?? 'unknown'}`;
  return result.kind === 'malformed' || result.kind === 'invalid'
    ? `ref-${result.kind}`
    : undefined;
}

export function renamedBranch(
  repository: GitRepository,
  ref: string,
  mark: string | undefined,
): BranchRename {
  const observed = parseBranchLogMark(mark);
  if (observed === undefined || !ref.startsWith(BRANCH_PREFIX)) return NO_RENAME;
  const storage = repository.refStorage?.read();
  if (storage?.kind === 'undetermined') return unknownRename(undeterminedCause(storage.head));
  if (storage !== undefined) return NO_RENAME;
  const origin = repository.readRef(ref);
  const originUnknown = refUnknown(origin);
  if (originUnknown !== undefined) return unknownRename(originUnknown);
  if (origin.kind !== 'absent') return NO_RENAME;
  const commonDir = repository.readCommonDir();
  if (commonDir.kind === 'unreadable')
    return unknownRename(`common-dir-unreadable:${boundedErrnoCode(commonDir.cause) ?? 'unknown'}`);
  const logs = join(commonDir.path, 'logs', 'refs', 'heads');
  let path: string;
  let log: { inode: bigint; bytes: Buffer };
  try {
    const candidates = branchLogsWithInode(logs, observed.inode);
    if (candidates.length !== 1) return NO_RENAME;
    [path] = candidates;
    log = readBranchLog(path);
  } catch (cause) {
    return isMissing(cause)
      ? NO_RENAME
      : unknownRename(`reflog-unreadable:${boundedErrnoCode(cause) ?? 'unknown'}`);
  }
  if (
    log.inode !== observed.inode ||
    log.bytes.length < observed.length ||
    digestOf(log.bytes.subarray(0, observed.length)) !== observed.digest
  )
    return NO_RENAME;
  let current = ref;
  for (const line of log.bytes.subarray(observed.length).toString('utf-8').split('\n')) {
    const tab = line.indexOf('\t');
    const rename = tab < 0 ? null : BRANCH_RENAME.exec(line.slice(tab + 1));
    if (rename !== null && rename[1] === current) current = rename[2];
  }
  const owner = `${BRANCH_PREFIX}${relative(logs, path).split(sep).join('/')}`;
  if (current === ref || current !== owner) return NO_RENAME;
  const target = repository.readRef(owner);
  const targetUnknown = refUnknown(target);
  if (targetUnknown !== undefined) return unknownRename(targetUnknown);
  return target.kind === 'present' ? { kind: 'renamed', ref: owner } : NO_RENAME;
}

export function inspectGitRepository(folder: string): GitRepositoryResult {
  const root = resolve(folder);
  return inspectRepositoryAt(root, '');
}

export function discoverGitRepository(startDir: string): GitRepositoryResult {
  const start = resolve(startDir);
  const home = resolve(homedir());
  if (start === home) return { kind: 'absent' };

  const direct = inspectRepositoryAt(start, '');
  if (direct.kind !== 'absent') return direct;

  let cursor = start;
  for (let depth = 0; depth < MAX_DISCOVERY_DEPTH; depth++) {
    if (cursor === home) return { kind: 'absent' };
    const parent = dirname(cursor);
    if (parent === cursor || parent === home) return { kind: 'absent' };

    const result = inspectRepositoryAt(parent, relative(parent, start));
    if (result.kind !== 'absent') return result;
    cursor = parent;
  }
  return { kind: 'absent' };
}

function inspectRepositoryAt(root: string, subPathInWorktree: string): GitRepositoryResult {
  const gitPath = join(root, '.git');
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(gitPath);
  } catch (cause) {
    if (isMissing(cause)) return { kind: 'absent' };
    return { kind: 'inaccessible', gitPath, cause };
  }

  if (stat.isDirectory()) {
    return {
      kind: 'repository',
      repository: new LocalGitRepository('directory', root, subPathInWorktree, gitPath, gitPath),
    };
  }
  if (!stat.isFile()) return { kind: 'absent' };

  let pointer: string;
  try {
    pointer = readFileSync(gitPath, 'utf-8').trim();
  } catch (cause) {
    return { kind: 'malformed-pointer', gitPath, target: '', cause };
  }
  const match = /^gitdir:[ \t]*(.+)$/.exec(pointer);
  if (!match) return { kind: 'malformed-pointer', gitPath, target: '' };

  const rawTarget = match[1].trim();
  const target = isAbsolute(rawTarget) ? rawTarget : resolve(root, rawTarget);
  try {
    if (!statSync(target).isDirectory()) {
      return { kind: 'malformed-pointer', gitPath, target };
    }
  } catch (cause) {
    return { kind: 'malformed-pointer', gitPath, target, cause };
  }

  return {
    kind: 'repository',
    repository: new LocalGitRepository('linked', root, subPathInWorktree, gitPath, target),
  };
}

function extractRemoteUrl(config: string, remote: string): string | null {
  let inRemote = false;
  for (const rawLine of config.split(/\r?\n/)) {
    const line = stripComment(rawLine);
    if (line.length === 0) continue;
    if (line.startsWith('[')) {
      const section = /^\[\s*remote\s+["'](.+)["']\s*\]$/.exec(line);
      inRemote = section?.[1] === remote;
      continue;
    }
    if (!inRemote) continue;
    const match = /^url\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = unquote(match[1]);
    if (value.length > 0) return value;
  }
  return null;
}

function stripComment(line: string): string {
  const commentIndex = line.search(/[;#]/);
  return (commentIndex === -1 ? line : line.slice(0, commentIndex)).trim();
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isMissing(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isSafeRef(ref: string): boolean {
  return (
    ref.startsWith('refs/') &&
    !ref.includes('\0') &&
    !ref.includes('\\') &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.endsWith('/')
  );
}

function parseRefValue(raw: string): GitRefValue | null {
  if (raw.length === 0) return null;
  const symbolic = /^ref:[ \t]*(refs\/.+)$/.exec(raw);
  if (symbolic) {
    return isSafeRef(symbolic[1]) ? { kind: 'symbolic', target: symbolic[1] } : null;
  }
  return isObjectId(raw) ? { kind: 'oid', oid: raw } : null;
}

export interface BrainHeadState {
  readonly branch: string | null;
  readonly oid: string | null;
}

export function readRepositoryHeadState(repository: GitRepository): BrainHeadState {
  const head = repository.readHead();
  if (head.kind === 'detached') return { branch: headBranchLabel(head), oid: head.oid };
  if (head.kind !== 'branch') return { branch: null, oid: null };

  const ref = repository.readRef(head.ref);
  const oid = ref.kind === 'present' && ref.value.kind === 'oid' ? ref.value.oid : null;
  return { branch: headBranchLabel(head), oid };
}

export function readBrainHeadState(brainRoot: string): BrainHeadState {
  const inspected = discoverGitRepository(brainRoot);
  return inspected.kind === 'repository'
    ? readRepositoryHeadState(inspected.repository)
    : { branch: null, oid: null };
}
