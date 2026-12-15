import { type FSWatcher, lstatSync, statSync, watch } from 'node:fs';
import { stat as pollStat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isSamePath } from '../folder-escape.ts';
import { encodeFsIdentity, probeFsIdentity } from '../fs-identity.ts';
import type { GitWatchTarget } from '../git-coverage/watch-targets.ts';

export interface GitWatchFailure {
  readonly cause: 'watch-failed' | 'watch-limit';
  readonly path: string | null;
  readonly detail: string | null;
}

interface GitMetadataWatchOptions {
  readonly onSignal: (cause: string) => void;
  readonly onFailure: (failure: GitWatchFailure) => void;
  readonly pollMs: number;
  readonly maxDirectories?: number;
  readonly maxPolls?: number;
}

const DEFAULT_MAX_DIRECTORIES = 512;
const DEFAULT_MAX_POLLS = 512;
const ANY_ENTRY = '*';

type Placement =
  | { readonly kind: 'directory'; readonly dir: string; readonly name: string }
  | { readonly kind: 'poll'; readonly path: string };

interface DirectoryWatch {
  readonly watcher: FSWatcher;
  readonly identity: string | null;
  names: ReadonlySet<string>;
  seen: ReadonlyMap<string, string>;
}

interface PollWatch {
  readonly timer: ReturnType<typeof setInterval>;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

function isStrictAncestor(candidate: string, of: string): boolean {
  const fromCandidate = relative(candidate, of);
  return fromCandidate !== '' && !fromCandidate.startsWith('..') && !isAbsolute(fromCandidate);
}

function place(
  target: GitWatchTarget,
  rootPath: string,
  worktreeRoots: readonly string[],
): Placement {
  const path = resolve(target.path);
  if (target.role === 'reftable' && isDirectory(path))
    return { kind: 'directory', dir: path, name: ANY_ENTRY };
  let child = path;
  let parent = dirname(path);
  while (!isDirectory(parent)) {
    const next = dirname(parent);
    if (next === parent) return { kind: 'poll', path };
    child = parent;
    parent = next;
  }
  if (
    isStrictAncestor(parent, rootPath) &&
    !worktreeRoots.some((worktreeRoot) => isSamePath(worktreeRoot, parent))
  )
    return { kind: 'poll', path };
  return { kind: 'directory', dir: parent, name: basename(child) };
}

function entryKey(path: string): string {
  try {
    const info = lstatSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
  } catch (error) {
    return `missing:${errorCode(error)}`;
  }
}

function snapshot(dir: string, names: ReadonlySet<string>): ReadonlyMap<string, string> {
  const seen = new Map<string, string>();
  for (const name of names) if (name !== ANY_ENTRY) seen.set(name, entryKey(join(dir, name)));
  return seen;
}

function directoryKey(path: string): string | null {
  const probe = probeFsIdentity(path);
  return probe.kind === 'present' && probe.isDirectory ? encodeFsIdentity(probe.identity) : null;
}

function polledKey(path: string): string {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.nlink}`;
  } catch (error) {
    return `missing:${errorCode(error)}`;
  }
}

export class GitMetadataWatch {
  readonly #options: GitMetadataWatchOptions;
  readonly #directories = new Map<string, DirectoryWatch>();
  readonly #polls = new Map<string, PollWatch>();
  #failure: GitWatchFailure | null = null;
  #closed = false;

  constructor(options: GitMetadataWatchOptions) {
    this.#options = options;
  }

  get failure(): GitWatchFailure | null {
    return this.#failure;
  }

  get watchedDirectoryCount(): number {
    return this.#directories.size;
  }

  get polledPathCount(): number {
    return this.#polls.size;
  }

  update(
    rootPath: string,
    targets: readonly GitWatchTarget[],
    worktreeRoots: readonly string[],
    polledPaths: readonly string[] = [],
  ): GitWatchFailure | null {
    if (this.#closed) return null;
    const wantedDirectories = new Map<string, Set<string>>();
    const wantedPolls = new Set<string>(polledPaths.map((path) => resolve(path)));
    for (const target of targets) {
      const placement = place(target, resolve(rootPath), worktreeRoots);
      if (placement.kind === 'poll') {
        wantedPolls.add(placement.path);
        continue;
      }
      const names = wantedDirectories.get(placement.dir) ?? new Set<string>();
      names.add(placement.name);
      wantedDirectories.set(placement.dir, names);
    }

    let failure: GitWatchFailure | null = null;
    const maxDirectories = this.#options.maxDirectories ?? DEFAULT_MAX_DIRECTORIES;
    const maxPolls = this.#options.maxPolls ?? DEFAULT_MAX_POLLS;
    if (wantedDirectories.size > maxDirectories)
      failure = {
        cause: 'watch-limit',
        path: null,
        detail: `${wantedDirectories.size} directories`,
      };
    if (wantedPolls.size > maxPolls)
      failure = { cause: 'watch-limit', path: null, detail: `${wantedPolls.size} polled paths` };

    for (const [dir, watched] of this.#directories) {
      if (wantedDirectories.has(dir) && watched.identity === directoryKey(dir)) continue;
      watched.watcher.close();
      this.#directories.delete(dir);
    }
    for (const [path, polled] of this.#polls) {
      if (wantedPolls.has(path)) continue;
      clearInterval(polled.timer);
      this.#polls.delete(path);
    }

    for (const [dir, names] of wantedDirectories) {
      const existing = this.#directories.get(dir);
      if (existing !== undefined) {
        existing.names = names;
        existing.seen = snapshot(dir, names);
        continue;
      }
      if (this.#directories.size >= maxDirectories) break;
      const armed = this.#watchDirectory(dir, names);
      if (armed !== null) failure ??= armed;
    }
    for (const path of wantedPolls) {
      if (this.#polls.has(path)) continue;
      if (this.#polls.size >= maxPolls) break;
      let seen = polledKey(path);
      let checking = false;
      const timer = setInterval(() => {
        if (this.#closed || checking) return;
        checking = true;
        void pollStat(path, { bigint: true })
          .then(
            (info) =>
              `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.nlink}`,
            (error: unknown) => `missing:${errorCode(error)}`,
          )
          .then((current) => {
            if (this.#closed || this.#polls.get(path)?.timer !== timer || current === seen) return;
            seen = current;
            this.#options.onSignal('polled');
          })
          .finally(() => {
            checking = false;
          });
      }, this.#options.pollMs);
      timer.unref();
      this.#polls.set(path, { timer });
    }
    this.#failure = failure;
    return failure;
  }

  close(): void {
    this.#closed = true;
    for (const watched of this.#directories.values()) watched.watcher.close();
    this.#directories.clear();
    for (const polled of this.#polls.values()) clearInterval(polled.timer);
    this.#polls.clear();
  }

  #watchDirectory(dir: string, names: ReadonlySet<string>): GitWatchFailure | null {
    const identity = directoryKey(dir);
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_event, filename) =>
        this.#onDirectoryEvent(dir, filename),
      );
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.#options.onSignal('metadata-vanished');
        return null;
      }
      return { cause: 'watch-failed', path: dir, detail: code };
    }
    watcher.on('error', (error) => {
      if (this.#closed) return;
      watcher.close();
      if (this.#directories.get(dir)?.watcher === watcher) this.#directories.delete(dir);
      const failure: GitWatchFailure = {
        cause: 'watch-failed',
        path: dir,
        detail: errorCode(error),
      };
      this.#failure = failure;
      this.#options.onFailure(failure);
    });
    this.#directories.set(dir, { watcher, identity, names, seen: snapshot(dir, names) });
    return null;
  }

  #onDirectoryEvent(dir: string, filename: string | Buffer | null): void {
    if (this.#closed) return;
    const watched = this.#directories.get(dir);
    if (watched === undefined) return;
    if (watched.names.has(ANY_ENTRY)) {
      this.#options.onSignal('metadata');
      return;
    }
    if (filename === null || filename.length === 0) {
      for (const [name, key] of watched.seen) {
        if (entryKey(join(dir, name)) === key) continue;
        this.#options.onSignal('metadata');
        return;
      }
      return;
    }
    const name = basename(typeof filename === 'string' ? filename : filename.toString('utf8'));
    if (watched.names.has(name)) this.#options.onSignal('metadata');
  }
}
