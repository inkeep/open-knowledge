import type { DirectorySortSpec } from '@inkeep/openknowledge-core/namespace/order';
import { toDate } from '@/lib/time';
import { fileEntryToTreePath } from './file-tree-adapter';
import { type NestedFileParents, NO_NESTED_PARENTS } from './file-tree-nesting';
import { compareFileOrder, type FileOrderItem, filesOrderOf } from './file-tree-order';
import { type FileEntry, isDocumentEntry, isFolderEntry } from './file-tree-utils';

export interface FileTreeSortCandidate {
  readonly path: string;
  readonly basename: string;
  readonly isDirectory: boolean;
  readonly segments?: readonly string[];
}

function leafOf(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

function fileEntryOrderPath(entry: FileEntry): string {
  if (isDocumentEntry(entry)) return `${entry.docName}${entry.docExt ?? '.md'}`;
  const treePath = fileEntryToTreePath(entry);
  return treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
}

function fileEntryOrderItem(entry: FileEntry): FileOrderItem {
  const path = fileEntryOrderPath(entry);
  return {
    folder: isFolderEntry(entry) && entry.link === undefined,
    path,
    id: entry.entryKey ?? path,
    updatedAt: toDate(entry.modified)?.getTime() ?? 0,
  };
}

export function compareFileEntries(
  left: FileEntry,
  right: FileEntry,
  sort: DirectorySortSpec,
): number {
  return compareFileOrder(fileEntryOrderItem(left), fileEntryOrderItem(right), filesOrderOf(sort));
}

function candidateOrderItem(candidate: FileTreeSortCandidate): FileOrderItem {
  const path = candidate.path.endsWith('/') ? candidate.path.slice(0, -1) : candidate.path;
  return { folder: candidate.isDirectory, path, id: path, updatedAt: 0 };
}

function resolveCandidate(
  candidate: FileTreeSortCandidate,
  entries: ReadonlyMap<string, FileEntry>,
): FileOrderItem {
  const entry =
    entries.get(candidate.path) ??
    (candidate.isDirectory && !candidate.path.endsWith('/')
      ? entries.get(`${candidate.path}/`)
      : undefined);
  return entry === undefined ? candidateOrderItem(candidate) : fileEntryOrderItem(entry);
}

function segmentsOf(candidate: FileTreeSortCandidate): readonly string[] {
  return candidate.segments ?? candidate.path.split('/').filter((segment) => segment !== '');
}

function siblingAt(
  candidate: FileTreeSortCandidate,
  segments: readonly string[],
  depth: number,
): FileTreeSortCandidate {
  const isDirectory = depth < segments.length - 1 || candidate.isDirectory;
  const path = segments.slice(0, depth + 1).join('/');
  return { path: isDirectory ? `${path}/` : path, basename: segments[depth] ?? '', isDirectory };
}

function compareSiblings(
  left: FileTreeSortCandidate,
  right: FileTreeSortCandidate,
  entries: ReadonlyMap<string, FileEntry>,
  sort: DirectorySortSpec,
): number {
  return (
    compareFileOrder(
      resolveCandidate(left, entries),
      resolveCandidate(right, entries),
      filesOrderOf(sort),
    ) || (left.path < right.path ? -1 : 1)
  );
}

export function treePathSortCandidate(path: string): FileTreeSortCandidate {
  return { path, basename: leafOf(path), isDirectory: path.endsWith('/') };
}

export function compareFileTreeCandidates(
  left: FileTreeSortCandidate,
  right: FileTreeSortCandidate,
  entries: ReadonlyMap<string, FileEntry>,
  sort: DirectorySortSpec,
  nestedParents: NestedFileParents = NO_NESTED_PARENTS,
): number {
  const leftSegments = segmentsOf(left);
  const rightSegments = segmentsOf(right);
  const shared = Math.min(leftSegments.length, rightSegments.length);
  for (let depth = 0; depth < shared; depth += 1) {
    if (leftSegments[depth] === rightSegments[depth]) continue;
    const leftSibling = siblingAt(left, leftSegments, depth);
    const rightSibling = siblingAt(right, rightSegments, depth);
    const leftPage = nestedParents.get(leftSibling.path);
    const rightPage = nestedParents.get(rightSibling.path);
    const leftAnchor = leftPage === undefined ? leftSibling : treePathSortCandidate(leftPage);
    const rightAnchor = rightPage === undefined ? rightSibling : treePathSortCandidate(rightPage);
    if (leftAnchor.path !== rightAnchor.path)
      return compareSiblings(leftAnchor, rightAnchor, entries, sort);
    if (leftPage === undefined) return -1;
    if (rightPage === undefined) return 1;
    return compareSiblings(leftSibling, rightSibling, entries, sort);
  }
  if (leftSegments.length !== rightSegments.length)
    return leftSegments.length < rightSegments.length ? -1 : 1;
  if (left.isDirectory === right.isDirectory) return 0;
  return left.isDirectory ? -1 : 1;
}

const PAGING_PREFETCH_ROWS = 20;

export function entryByTreePath(entries: readonly FileEntry[]): ReadonlyMap<string, FileEntry> {
  const byPath = new Map<string, FileEntry>();
  for (const entry of entries) {
    byPath.set(fileEntryToTreePath(entry), entry);
    if (isDocumentEntry(entry)) byPath.set(`${entry.docName}${entry.docExt ?? '.md'}`, entry);
  }
  return byPath;
}

function parentTreeDirectory(treePath: string): string {
  const stem = treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
  const slash = stem.lastIndexOf('/');
  return slash < 0 ? '' : stem.slice(0, slash + 1);
}

export function directoryPagingTailPaths(
  entries: readonly FileEntry[],
  directoriesWithMore: ReadonlySet<string>,
  sort: DirectorySortSpec,
): ReadonlyMap<string, string> {
  const tails = new Map<string, string>();
  if (directoriesWithMore.size === 0) return tails;
  const children = new Map<string, FileEntry[]>();
  for (const entry of entries) {
    const parent = parentTreeDirectory(fileEntryToTreePath(entry));
    if (!directoriesWithMore.has(parent)) continue;
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [entry]);
    else list.push(entry);
  }
  for (const directory of directoriesWithMore) {
    const ordered = [...(children.get(directory) ?? [])].sort((left, right) =>
      compareFileEntries(left, right, sort),
    );
    for (const entry of ordered.slice(-PAGING_PREFETCH_ROWS))
      tails.set(fileEntryToTreePath(entry), directory);
    if (ordered.length === 0 && directory !== '') tails.set(directory, directory);
  }
  return tails;
}
