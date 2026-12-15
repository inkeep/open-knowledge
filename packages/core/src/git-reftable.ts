import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitFailureCause, scrubbedGitEnvironment } from './git/git-child-process.ts';
import { boundedErrnoCode } from './util/cause-code.ts';

export interface ReftableReaderOptions {
  readonly git?: string;
  readonly timeoutMs?: number;
}

export type GitRefValue =
  | { readonly kind: 'oid'; readonly oid: string }
  | { readonly kind: 'symbolic'; readonly target: string };

type ReftableHead =
  | { readonly kind: 'branch'; readonly ref: string }
  | { readonly kind: 'detached'; readonly oid: string };

export type ReftableSnapshot = {
  readonly kind: 'read';
  readonly head: ReftableHead;
  readonly refs: ReadonlyMap<string, GitRefValue>;
  readonly rootRefs: ReadonlySet<string>;
};

type ReftableFailure = { readonly kind: 'failed'; readonly cause: string };

export type ReftableRead = ReftableSnapshot | { readonly kind: 'raced' } | ReftableFailure;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const CACHE_LIMIT = 32;
const FAILURE_HOLD_MS = 30_000;
export const BRANCH_PREFIX = 'refs/heads/';

const snapshots = new Map<string, ReftableSnapshot>();
const failures = new Map<string, { readonly cause: string; readonly at: number }>();

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return value;
}

function recall<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key);
  if (value !== undefined) remember(cache, key, value);
  return value;
}

function fileState(path: string): string {
  const entry = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (entry === undefined) return 'missing';
  const bytes = readFileSync(path);
  return `${entry.ino}:${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function directoryIdentity(path: string): string {
  const real = realpathSync(path);
  const entry = statSync(real, { bigint: true });
  return `${entry.dev}:${entry.ino}:${encodeURIComponent(real)}`;
}

function reftableKey(gitDir: string, commonDir: string): string {
  return [
    directoryIdentity(gitDir),
    fileState(join(gitDir, 'HEAD')),
    fileState(join(gitDir, 'commondir')),
    directoryIdentity(commonDir),
    fileState(join(gitDir, 'reftable', 'tables.list')),
    fileState(join(commonDir, 'reftable', 'tables.list')),
  ].join('|');
}

type GitRun =
  | { readonly ok: true; readonly stdout: string; readonly status: number }
  | { readonly ok: false; readonly cause: string };

function runGit(
  gitDir: string,
  args: readonly string[],
  options: ReftableReaderOptions,
  allowedExit: readonly number[] = [0],
): GitRun {
  let env: NodeJS.ProcessEnv;
  try {
    env = scrubbedGitEnvironment();
  } catch (cause) {
    return { ok: false, cause: `environment-${boundedErrnoCode(cause) ?? 'unknown'}` };
  }
  const result = spawnSync(options.git ?? 'git', ['--no-pager', `--git-dir=${gitDir}`, ...args], {
    cwd: dirname(process.execPath),
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
  if (result.error !== undefined)
    return { ok: false, cause: gitFailureCause({ kind: 'spawn-error', error: result.error }) };
  if (result.signal !== null)
    return { ok: false, cause: gitFailureCause({ kind: 'signal', signal: result.signal }) };
  if (result.status === null || !allowedExit.includes(result.status))
    return { ok: false, cause: gitFailureCause({ kind: 'exit', status: result.status }) };
  return { ok: true, stdout: result.stdout, status: result.status };
}

export function isObjectId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function failed(cause: string): ReftableFailure {
  return { kind: 'failed', cause };
}

function keyOrFailure(
  gitDir: string,
  commonDir: string,
): { readonly key: string } | ReftableFailure {
  try {
    return { key: reftableKey(gitDir, commonDir) };
  } catch (cause) {
    return failed(`store-${boundedErrnoCode(cause) ?? 'unknown'}`);
  }
}

function parseSnapshot(
  listing: string,
  unbornHead: () => GitRun,
): ReftableSnapshot | ReftableFailure {
  const refs = new Map<string, GitRefValue>();
  const rootRefs = new Set<string>();
  let head: ReftableHead | undefined;
  for (const line of listing.split('\n')) {
    if (line.length === 0) continue;
    const [name, oid, symref, ...rest] = line.split('\0');
    if (name === undefined || oid === undefined || symref === undefined || rest.length > 0)
      return failed('reftable-listing-malformed');
    if (name === 'HEAD') {
      if (symref.startsWith(BRANCH_PREFIX)) head = { kind: 'branch', ref: symref };
      else if (symref.length === 0 && isObjectId(oid)) head = { kind: 'detached', oid };
      else return failed('reftable-head-malformed');
    } else if (name.startsWith(BRANCH_PREFIX)) {
      if (symref.startsWith('refs/')) refs.set(name, { kind: 'symbolic', target: symref });
      else if (symref.length === 0 && isObjectId(oid)) refs.set(name, { kind: 'oid', oid });
      else return failed('reftable-listing-malformed');
    } else if (!name.startsWith('refs/')) rootRefs.add(name);
  }
  if (head === undefined) {
    const symbolic = unbornHead();
    if (!symbolic.ok) return failed(symbolic.cause);
    const ref = symbolic.stdout.trim();
    if (symbolic.status !== 0 || !ref.startsWith(BRANCH_PREFIX))
      return failed('reftable-head-unresolved');
    head = { kind: 'branch', ref };
  }
  return { kind: 'read', head, refs, rootRefs };
}

export function readReftable(
  gitDir: string,
  commonDir: string,
  options: ReftableReaderOptions = {},
): ReftableRead {
  const before = keyOrFailure(gitDir, commonDir);
  if (!('key' in before)) return before;
  const cached = recall(snapshots, before.key);
  if (cached !== undefined) return cached;
  const held = failures.get(before.key);
  if (held !== undefined && performance.now() - held.at < FAILURE_HOLD_MS)
    return failed(held.cause);
  const hold = (cause: string): ReftableRead => {
    remember(failures, before.key, { cause, at: performance.now() });
    return failed(cause);
  };
  const listing = runGit(
    gitDir,
    ['for-each-ref', '--include-root-refs', '--format=%(refname)%00%(objectname)%00%(symref)'],
    options,
  );
  if (!listing.ok) return hold(listing.cause);
  const snapshot = parseSnapshot(listing.stdout, () =>
    runGit(gitDir, ['symbolic-ref', '-q', 'HEAD'], options, [0, 1]),
  );
  if (snapshot.kind === 'failed') return hold(snapshot.cause);
  const after = keyOrFailure(gitDir, commonDir);
  if (!('key' in after)) return after;
  if (after.key !== before.key) return { kind: 'raced' };
  return remember(snapshots, before.key, snapshot);
}
