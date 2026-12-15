import { fileEntryToTreePath } from './file-tree-adapter';
import type { FileEntry } from './file-tree-utils';

export const STALE_REFRESH_PRESERVE_WINDOW_MS = 5_000;

export function mergeAndPruneRecentLocalAdds(
  serverEntries: readonly FileEntry[],
  localEntries: readonly FileEntry[],
  recentAdds: Map<string, number>,
  now: number = Date.now(),
): FileEntry[] {
  if (recentAdds.size === 0) return [...serverEntries];
  const serverPaths = new Set(serverEntries.map((entry) => fileEntryToTreePath(entry)));
  const preservedLocal: FileEntry[] = [];
  for (const localEntry of localEntries) {
    const treePath = fileEntryToTreePath(localEntry);
    if (serverPaths.has(treePath)) {
      recentAdds.delete(treePath);
      continue;
    }
    const addedAt = recentAdds.get(treePath);
    if (addedAt === undefined) continue;
    if (now - addedAt > STALE_REFRESH_PRESERVE_WINDOW_MS) {
      recentAdds.delete(treePath);
      continue;
    }
    preservedLocal.push(localEntry);
  }
  if (preservedLocal.length === 0) return [...serverEntries];
  return [...serverEntries, ...preservedLocal];
}

export function entryParentPath(treePath: string): string {
  const stem = treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
  const slash = stem.lastIndexOf('/');
  return slash < 0 ? '' : stem.slice(0, slash + 1);
}

function isWithinTreeDirectory(directoryTreePath: string, treePath: string): boolean {
  return treePath !== directoryTreePath && treePath.startsWith(directoryTreePath);
}

export interface DirectoryWindowOptions {
  readonly complete: boolean;
  readonly confirmedFolders?: ReadonlySet<string> | undefined;
  readonly keepChildFolder: (folderTreePath: string) => boolean;
  readonly recentAdds: Map<string, number>;
  readonly now?: number;
}

function withoutPriorLocations(
  current: readonly FileEntry[],
  incoming: readonly FileEntry[],
): readonly FileEntry[] {
  const incomingPaths = new Set(incoming.map(fileEntryToTreePath));
  const locations = new Map<string, string>();
  for (const entry of incoming) {
    if (entry.entryKey) locations.set(entry.entryKey, fileEntryToTreePath(entry));
  }
  if (locations.size === 0) return current;
  const links = new Set<string>();
  for (const entry of current) {
    if (entry.kind === 'folder' && entry.link) links.add(fileEntryToTreePath(entry));
  }
  function view(path: string) {
    if (links.size === 0) return '';
    for (let parent = entryParentPath(path); parent; parent = entryParentPath(parent)) {
      if (links.has(parent)) return parent;
    }
    return '';
  }
  const movedFolders = new Set<string>();
  const retained = current.filter((entry) => {
    if (!entry.entryKey) return true;
    const next = locations.get(entry.entryKey);
    if (next === undefined) return true;
    const previous = fileEntryToTreePath(entry);
    if (previous === next || view(previous) !== view(next)) return true;
    if (entry.kind === 'folder') movedFolders.add(previous);
    return incomingPaths.has(previous);
  });
  if (!movedFolders.size) return retained;
  return retained.filter((entry) => {
    for (
      let parent = entryParentPath(fileEntryToTreePath(entry));
      parent;
      parent = entryParentPath(parent)
    ) {
      if (movedFolders.has(parent)) return false;
    }
    return true;
  });
}

export function spliceDirectoryWindow(
  currentEntries: readonly FileEntry[],
  directoryTreePath: string,
  serverChildren: readonly FileEntry[],
  options: DirectoryWindowOptions,
): FileEntry[] {
  const currentChildren: FileEntry[] = [];
  const passthrough: FileEntry[] = [];
  for (const entry of withoutPriorLocations(currentEntries, serverChildren)) {
    if (entryParentPath(fileEntryToTreePath(entry)) === directoryTreePath)
      currentChildren.push(entry);
    else passthrough.push(entry);
  }
  const merged = mergeAndPruneRecentLocalAdds(
    serverChildren,
    currentChildren,
    options.recentAdds,
    options.now,
  );
  const mergedPaths = new Set(merged.map((entry) => fileEntryToTreePath(entry)));
  if (!options.complete || options.confirmedFolders !== undefined) {
    for (const entry of currentChildren) {
      const treePath = fileEntryToTreePath(entry);
      if (mergedPaths.has(treePath) || !treePath.endsWith('/')) continue;
      if (
        !options.confirmedFolders?.has(treePath) &&
        (options.complete || !options.keepChildFolder(treePath))
      )
        continue;
      merged.push(entry);
      mergedPaths.add(treePath);
    }
  }
  const survivingFolders = new Set([...mergedPaths].filter((path) => path.endsWith('/')));
  const kept = passthrough.filter((entry) => {
    const treePath = fileEntryToTreePath(entry);
    if (!isWithinTreeDirectory(directoryTreePath, treePath)) return true;
    const rest = treePath.slice(directoryTreePath.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return true;
    const childFolder = directoryTreePath + rest.slice(0, slash + 1);
    return (
      survivingFolders.has(childFolder) ||
      (!options.complete && options.keepChildFolder(childFolder))
    );
  });
  return [...kept, ...merged];
}

export function upsertDirectoryEntries(
  currentEntries: readonly FileEntry[],
  incomingEntries: readonly FileEntry[],
): FileEntry[] {
  if (incomingEntries.length === 0) return [...currentEntries];
  const incoming = new Map(incomingEntries.map((entry) => [fileEntryToTreePath(entry), entry]));
  const merged = withoutPriorLocations(currentEntries, incomingEntries).map((entry) => {
    const treePath = fileEntryToTreePath(entry);
    const replacement = incoming.get(treePath);
    if (replacement === undefined) return entry;
    incoming.delete(treePath);
    return replacement;
  });
  return [...merged, ...incoming.values()];
}

export function ensureFolderEntries(
  currentEntries: readonly FileEntry[],
  folderPaths: readonly string[],
): FileEntry[] {
  const present = new Set(currentEntries.map((entry) => fileEntryToTreePath(entry)));
  const additions: FileEntry[] = [];
  for (const folderPath of folderPaths) {
    const segments = folderPath.split('/').filter(Boolean);
    for (let index = 1; index <= segments.length; index += 1) {
      const path = segments.slice(0, index).join('/');
      const treePath = `${path}/`;
      if (present.has(treePath)) continue;
      present.add(treePath);
      additions.push({ kind: 'folder', path, size: 0, modified: '', hasChildren: true });
    }
  }
  return additions.length === 0 ? [...currentEntries] : [...currentEntries, ...additions];
}

export function pruneDirectoryContents(
  currentEntries: readonly FileEntry[],
  directoryTreePath: string,
  options: { readonly includeSelf: boolean },
): FileEntry[] {
  return currentEntries.filter((entry) => {
    const treePath = fileEntryToTreePath(entry);
    if (options.includeSelf && treePath === directoryTreePath) return false;
    return !isWithinTreeDirectory(directoryTreePath, treePath);
  });
}
