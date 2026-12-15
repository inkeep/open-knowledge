import { type Dirent, lstatSync, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isLocalReadUnavailable, isMissingEntry } from './errno.ts';
import { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import type { RawEventKind } from './folder-watcher.ts';

export interface RegisteredFolderWatcher {
  close(): Promise<void>;
  getWatched(): Record<string, string[]>;
  activate?(): void;
}

interface NativeFolderWatcherOptions {
  readonly folder: string;
  readonly ignored: (path: string, stats?: Stats) => boolean;
  readonly excludedDirectories: Map<string, string>;
  readonly maxPendingPaths: number;
  readonly onEvent: (kind: RawEventKind, path: string) => void;
  readonly onRecovery: () => void;
  readonly onRootGone: () => void;
  readonly onError: (error: unknown) => void;
  readonly onEntryError?: (error: unknown) => void;
  readonly subscribe?: typeof subscribeCoreFolderChanges;
}

interface ClassifiedFolderEvent {
  readonly path: string;
  readonly type: 'create' | 'update' | 'delete';
}

type EntryMap = Map<string, Stats>;

export async function openNativeFolderWatcher(
  options: NativeFolderWatcherOptions,
): Promise<RegisteredFolderWatcher> {
  const root = resolve(options.folder);
  let entries: EntryMap = new Map();
  let ignoredDirectories: EntryMap = new Map();
  const children = new Map<string, Set<string>>();
  let subscription: Awaited<ReturnType<typeof subscribeCoreFolderChanges>> | null = null;
  let active = false;
  let closed = false;
  let needsRecovery = false;
  let rootGone = false;
  let buffered = new Map<string, ClassifiedFolderEvent>();
  let closePromise: Promise<void> | null = null;

  function indexPath(path: string): void {
    for (let child = path; child !== root; child = dirname(child)) {
      const parent = dirname(child);
      const siblings = children.get(parent);
      if (siblings === undefined) children.set(parent, new Set([child]));
      else siblings.add(child);
    }
  }

  function indexInventory(): void {
    children.clear();
    for (const path of entries.keys()) indexPath(path);
    for (const path of ignoredDirectories.keys()) indexPath(path);
  }

  function subtreePaths(path: string): string[] {
    const paths = [path];
    for (const parent of paths) {
      const descendants = children.get(parent);
      if (descendants !== undefined) for (const child of descendants) paths.push(child);
    }
    return paths.sort((a, b) => b.length - a.length);
  }

  function within(path: string): boolean {
    const rel = relative(root, path);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }

  function stat(path: string): Stats | undefined {
    try {
      return lstatSync(path);
    } catch (error) {
      if (isMissingEntry(error)) return undefined;
      throw error;
    }
  }

  function ignored(path: string, stats: Stats | undefined, inventory = entries): boolean {
    const ancestors: string[] = [];
    for (let parent = dirname(path); parent !== root; parent = dirname(parent)) {
      if (parent === dirname(parent)) return true;
      ancestors.push(parent);
    }
    for (const parent of ancestors.reverse()) {
      const parentStat = inventory.get(parent) ?? ignoredDirectories.get(parent) ?? stat(parent);
      if (parentStat?.isSymbolicLink()) return true;
      if (options.ignored(parent, parentStat)) {
        if (inventory === entries && parentStat?.isDirectory()) {
          ignoredDirectories.set(parent, parentStat);
          indexPath(parent);
        }
        return true;
      }
    }
    return stats?.isSymbolicLink() === true || options.ignored(path, stats);
  }

  function ignoredByCachedAncestor(path: string): boolean {
    for (let parent = dirname(path); parent !== root; parent = dirname(parent)) {
      if (parent === dirname(parent)) return true;
      const stats = ignoredDirectories.get(parent);
      if (stats !== undefined && options.ignored(parent, stats)) return true;
    }
    return false;
  }

  async function snapshot(): Promise<{ entries: EntryMap; ignored: EntryMap }> {
    const found: EntryMap = new Map();
    const excluded: EntryMap = new Map();
    const visit = async (directory: string): Promise<void> => {
      if (closed) return;
      let children: Dirent[];
      try {
        children = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (directory === root) throw error;
        if (isMissingEntry(error)) {
          found.delete(directory);
          needsRecovery = true;
          return;
        }
        if (!isLocalReadUnavailable(error)) throw error;
        (options.onEntryError ?? options.onError)(error);
        needsRecovery = true;
        return;
      }
      for (const child of children) {
        if (closed) return;
        const path = join(directory, child.name);
        let stats: Stats;
        try {
          stats = await lstat(path);
        } catch (error) {
          if (isMissingEntry(error)) {
            needsRecovery = true;
            continue;
          }
          if (!isLocalReadUnavailable(error)) throw error;
          (options.onEntryError ?? options.onError)(error);
          needsRecovery = true;
          continue;
        }
        if (ignored(path, stats, found)) {
          if (stats.isDirectory()) excluded.set(path, stats);
          continue;
        }
        found.set(path, stats);
        if (stats.isDirectory()) await visit(path);
      }
    };
    found.set(root, await lstat(root));
    await visit(root);
    return { entries: found, ignored: excluded };
  }

  function recover(): void {
    if (closed) return;
    if (!active) needsRecovery = true;
    else options.onRecovery();
  }

  function loseRoot(): void {
    if (closed) return;
    if (!active) rootGone = true;
    else options.onRootGone();
  }

  function reportEventFailure(error: unknown): { readonly treeLost: boolean } {
    if (isLocalReadUnavailable(error)) {
      (options.onEntryError ?? options.onError)(error);
      return { treeLost: false };
    }
    options.onError(error);
    return { treeLost: true };
  }

  function forgetTree(path: string, removed = subtreePaths(path)): void {
    for (const key of removed) {
      entries.delete(key);
      options.excludedDirectories.delete(key);
      ignoredDirectories.delete(key);
      children.delete(key);
    }
    children.get(dirname(path))?.delete(path);
    let parent = dirname(path);
    while (
      parent !== root &&
      !entries.has(parent) &&
      !ignoredDirectories.has(parent) &&
      children.get(parent)?.size === 0
    ) {
      children.delete(parent);
      const next = dirname(parent);
      children.get(next)?.delete(parent);
      parent = next;
    }
  }

  function deliver(event: ClassifiedFolderEvent): void {
    if (closed) return;
    const path = resolve(event.path);
    if (!within(path)) {
      if (relative(root, path) === '') recover();
      return;
    }
    if (ignoredByCachedAncestor(path)) return;
    const previous = entries.get(path);
    if (event.type === 'delete') {
      if (ignored(path, previous ?? ignoredDirectories.get(path))) {
        forgetTree(path);
        return;
      }
      if (previous === undefined) {
        forgetTree(path);
        recover();
        return;
      }
      const removed = subtreePaths(path);
      for (const candidate of removed) {
        const stats = entries.get(candidate);
        if (stats !== undefined && !ignored(candidate, stats)) {
          options.onEvent(stats.isDirectory() ? 'unlinkDir' : 'unlink', candidate);
        }
      }
      forgetTree(path, removed);
      return;
    }
    const current = stat(path);
    if (ignored(path, current)) {
      if (current?.isDirectory()) {
        ignoredDirectories.set(path, current);
        indexPath(path);
      }
      return;
    }
    if (current === undefined) {
      recover();
      return;
    }
    const changedKind = previous !== undefined && previous.isDirectory() !== current.isDirectory();
    const replacedDirectory =
      previous?.isDirectory() === true &&
      current.isDirectory() &&
      (previous.dev !== current.dev || previous.ino !== current.ino);
    if (changedKind || replacedDirectory) {
      forgetTree(path);
      recover();
    }
    ignoredDirectories.delete(path);
    options.excludedDirectories.delete(path);
    entries.set(path, current);
    indexPath(path);
    if (current.isDirectory()) {
      if (event.type === 'create') options.onEvent('addDir', path);
      else if (previous === undefined) recover();
    } else {
      options.onEvent(event.type === 'create' ? 'add' : 'change', path);
    }
  }

  function receive(event: ClassifiedFolderEvent): void {
    if (closed) return;
    if (!active) {
      if (buffered.size >= options.maxPendingPaths && !buffered.has(event.path)) {
        buffered.clear();
        needsRecovery = true;
      }
      buffered.set(event.path, event);
      return;
    }
    try {
      deliver(event);
    } catch (error) {
      if (reportEventFailure(error).treeLost) recover();
    }
  }

  function receiveInvalidation(eventType: 'rename' | 'change', filename: string | null): void {
    if (closed) return;
    if (eventType === 'rename' && filename !== null && isAbsolute(filename)) {
      loseRoot();
      return;
    }
    if (filename === null || filename === '' || isAbsolute(filename)) {
      recover();
      return;
    }
    const path = resolve(root, filename);
    if (!within(path)) {
      recover();
      return;
    }
    try {
      if (ignoredByCachedAncestor(path)) return;
      const current = stat(path);
      const previous = entries.get(path);
      if (current === undefined) {
        if (ignored(path, previous ?? ignoredDirectories.get(path))) {
          forgetTree(path);
          return;
        }
        if (previous === undefined) {
          forgetTree(path);
          recover();
          return;
        }
        receive({ type: 'delete', path });
        return;
      }
      const type = eventType === 'change' || previous !== undefined ? 'update' : 'create';
      receive({ type, path });
    } catch (error) {
      if (reportEventFailure(error).treeLost) recover();
    }
  }

  try {
    const before = await snapshot();
    entries = before.entries;
    ignoredDirectories = before.ignored;
    indexInventory();
    const onError = (error: unknown): void => {
      options.onError(error);
      recover();
    };
    subscription = await (options.subscribe ?? subscribeCoreFolderChanges)({
      folder: root,
      onEvent: receiveInvalidation,
      onError,
      onRescan: recover,
    });
    const after = await snapshot();
    needsRecovery ||=
      entries.size !== after.entries.size ||
      [...entries].some(([path, old]) => {
        const current = after.entries.get(path);
        return (
          current === undefined ||
          old.ino !== current.ino ||
          old.mtimeMs !== current.mtimeMs ||
          old.size !== current.size
        );
      });
    entries = after.entries;
    ignoredDirectories = after.ignored;
    indexInventory();
  } catch (error) {
    closed = true;
    try {
      await subscription?.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Native folder watcher registration failed');
    }
    throw error;
  }

  return {
    activate() {
      if (closed || active) return;
      active = true;
      if (rootGone) {
        options.onRootGone();
        return;
      }
      const queued = buffered;
      buffered = new Map();
      for (const event of queued.values()) {
        try {
          deliver(event);
        } catch (error) {
          if (reportEventFailure(error).treeLost) needsRecovery = true;
        }
      }
      if (needsRecovery) {
        needsRecovery = false;
        recover();
      }
    },
    getWatched() {
      const watched: Record<string, string[]> = {};
      for (const [path, stats] of entries) {
        if (stats.isDirectory()) watched[path] = [];
      }
      for (const path of entries.keys()) watched[dirname(path)]?.push(basename(path));
      return watched;
    },
    close() {
      if (closePromise !== null) return closePromise;
      closed = true;
      buffered.clear();
      entries.clear();
      ignoredDirectories.clear();
      children.clear();
      closePromise = Promise.resolve()
        .then(() => subscription?.close())
        .then(() => {})
        .catch((error: unknown) => {
          closePromise = null;
          throw error;
        });
      return closePromise;
    },
  };
}
