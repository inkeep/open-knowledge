import { isReservedConfigSegment } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import type { UploadAssetSuccess } from '@inkeep/openknowledge-core/schemas/api';
import type { ContextMenuItem, FileTreeDropTarget } from '@pierre/trees';
import {
  type DocumentEntry,
  type FileEntry,
  isAssetEntry,
  isDocumentEntry,
  isFolderEntry,
} from '@/components/file-tree-utils';
import { createdFileName, nextFreeName } from '@/lib/create-page';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';
import { OK_SIDEBAR_DRAG_MIME } from '@/lib/sidebar-drag';

function findDocumentByTreePath(
  treePath: string,
  documents: readonly FileEntry[],
): DocumentEntry | undefined {
  return documents.find(
    (entry): entry is DocumentEntry => isDocumentEntry(entry) && entry.documentPath === treePath,
  );
}

export function findEntryByTreePath(
  treePath: string,
  documents: readonly FileEntry[],
): FileEntry | undefined {
  return documents.find((entry) => fileEntryToTreePath(entry) === treePath);
}

export function fileEntryToTreePath(entry: FileEntry): string {
  if (isFolderEntry(entry)) return folderPathToTreeDirectoryPath(entry.path);
  return isAssetEntry(entry) ? (entry.treePath ?? entry.path) : entry.documentPath;
}

export function treeDirectoryPathToFolderPath(treePath: string): string {
  return stripTrailingSlash(treePath);
}

export function folderPathToTreeDirectoryPath(folderPath: string): string {
  const trimmed = stripTrailingSlash(folderPath.trim());
  return trimmed ? `${trimmed}/` : '';
}

export function documentsToTreePaths(documents: readonly FileEntry[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of documents) {
    const path = fileEntryToTreePath(entry);
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

export function treePathSignature(paths: readonly string[]): string {
  return [...paths].sort().join('\0');
}

export function collectTreeFolderPathsFromDocuments(documents: readonly FileEntry[]): string[] {
  const folderPaths = new Set<string>();
  for (const entry of documents) {
    const path = isFolderEntry(entry)
      ? entry.path
      : isAssetEntry(entry)
        ? entry.path
        : entry.documentPath;
    const segments = path.split('/').filter(Boolean);
    if (!entry.localOnly && segments.some(isReservedConfigSegment)) continue;
    if (isFolderEntry(entry)) {
      const folderPath = folderPathToTreeDirectoryPath(entry.path);
      if (folderPath) folderPaths.add(folderPath);
    }
    const folderSegmentLimit = isFolderEntry(entry) ? segments.length : segments.length - 1;
    for (let i = 1; i <= folderSegmentLimit; i++) {
      folderPaths.add(`${segments.slice(0, i).join('/')}/`);
    }
  }
  return [...folderPaths].sort();
}

export function computeTreeAncestorPaths(path: string | null): string[] {
  if (!path) return [];
  const normalized = stripTrailingSlash(path);
  const segments = normalized.split('/').filter(Boolean);
  const ancestors: string[] = [];
  const folderSegmentCount = path.endsWith('/') ? segments.length : segments.length - 1;
  for (let i = 1; i <= folderSegmentCount; i++) {
    ancestors.push(`${segments.slice(0, i).join('/')}/`);
  }
  return ancestors;
}

export function resolveExtensionlessAssetPath(
  path: string,
  documents: readonly FileEntry[],
): string | null {
  const slash = path.lastIndexOf('/');
  const parentPrefix = slash === -1 ? '' : path.slice(0, slash + 1);
  const stem = slash === -1 ? path : path.slice(slash + 1);
  const candidates = documents.filter(
    (candidate): candidate is Extract<FileEntry, { kind: 'asset' }> => {
      if (!isAssetEntry(candidate) || !candidate.path.startsWith(parentPrefix)) return false;
      const name = candidate.path.slice(parentPrefix.length);
      return !name.includes('/') && name.startsWith(`${stem}.`);
    },
  );
  return candidates.length === 1 ? candidates[0].path : null;
}

function resolveAssetTargetPath(treePath: string, documents: readonly FileEntry[]): string | null {
  if (isPagePath(treePath)) return null;
  const direct = documents.find(
    (candidate): candidate is Extract<FileEntry, { kind: 'asset' }> =>
      isAssetEntry(candidate) && candidate.path === treePath,
  );
  if (direct) return direct.path;
  if (getTreeBasename(treePath).includes('.')) return treePath;
  return resolveExtensionlessAssetPath(treePath, documents);
}

interface FileTreeTargetWithTreePath {
  kind: 'folder' | 'file' | 'asset';
  name: string;
  path: string;
  treePath: string;
}

export function treeItemToTarget(
  item: ContextMenuItem,
  documents: readonly FileEntry[],
): FileTreeTargetWithTreePath {
  const name = stripTrailingSlash(getTreeBasename(item.path));
  if (item.kind === 'directory') {
    return {
      kind: 'folder',
      name,
      path: treeDirectoryPathToFolderPath(item.path),
      treePath: folderPathToTreeDirectoryPath(item.path),
    };
  }
  if (findDocumentByTreePath(item.path, documents) === undefined) {
    const assetPath = resolveAssetTargetPath(item.path, documents);
    if (assetPath) {
      return {
        kind: 'asset',
        name: getTreeBasename(assetPath),
        path: assetPath,
        treePath: assetPath,
      };
    }
  }
  return { kind: 'file', name, path: item.path, treePath: item.path };
}

export function relativePathForTreeItem(item: ContextMenuItem): string {
  return item.kind === 'directory' ? treeDirectoryPathToFolderPath(item.path) : item.path;
}

export function createTreePlaceholder(
  kind: 'file' | 'folder',
  parentFolderPath: string,
  existingTreePaths: readonly string[],
): { addPath: string; renamePath: string } {
  const parent = folderPathToTreeDirectoryPath(parentFolderPath);
  if (kind === 'file') {
    const pageStems = existingTreePaths.flatMap((path) => {
      const extension = pageExtensionOf(path);
      return extension === '' ? [] : [path.slice(0, -extension.length)];
    });
    const candidate = newPagePath(
      nextFreeName(
        pageStems,
        (attempt) => `${parent}Untitled${attempt === 1 ? '' : ` ${attempt}`}`,
      ),
    );
    return { addPath: candidate, renamePath: candidate };
  }
  const existing = new Set(existingTreePaths);
  for (let i = 0; i < 100; i++) {
    const suffix = i === 0 ? '' : ` ${i + 1}`;
    const directory = `${parent}New Folder${suffix}/`;
    if (!existing.has(directory)) {
      return { addPath: directory, renamePath: directory };
    }
  }

  throw new Error('Could not allocate a unique tree placeholder');
}

export function namedPlaceholderDestination(
  placeholderTreePath: string,
  destinationTreePath: string,
): string {
  const slash = destinationTreePath.lastIndexOf('/');
  const pageExtension =
    pageExtensionOf(placeholderTreePath).toLowerCase() === '.mdx' ? '.mdx' : '.md';
  return `${destinationTreePath.slice(0, slash + 1)}${createdFileName(
    destinationTreePath.slice(slash + 1),
    pageExtension,
  )}`;
}

export function computeTreeDropDestinationPath(
  sourcePath: string,
  target: FileTreeDropTarget,
): string {
  if (target.kind === 'root' || target.directoryPath == null) return getTreeBasename(sourcePath);
  return `${target.directoryPath}${getTreeBasename(sourcePath)}`;
}

export function parentFolderPathForTreeItemDropTarget(treePath: string, isFolder: boolean): string {
  if (isFolder) {
    return treeDirectoryPathToFolderPath(folderPathToTreeDirectoryPath(treePath));
  }
  const slash = treePath.lastIndexOf('/');
  return slash === -1 ? '' : treePath.slice(0, slash);
}

export function uploadParentPathForFolderDrop(parentFolderPath: string, fileName: string): string {
  const parent = treeDirectoryPathToFolderPath(folderPathToTreeDirectoryPath(parentFolderPath));
  return parent ? `${parent}/${fileName}` : fileName;
}

export function uploadedPathForSidebarDrop(
  parentFolderPath: string,
  success: UploadAssetSuccess,
): string {
  return (success.path ?? uploadParentPathForFolderDrop(parentFolderPath, success.src)).replace(
    /^\/+/,
    '',
  );
}

interface ExternalFileDragLike {
  dataTransfer?: {
    types?: Iterable<string> | ArrayLike<string>;
  } | null;
}

interface ExternalFileDropLike {
  dataTransfer?: {
    files?: Iterable<File> | ArrayLike<File>;
  } | null;
}

export function isExternalFileDrag(event: ExternalFileDragLike): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  const list = Array.from(types);
  return list.includes('Files') && !list.includes(OK_SIDEBAR_DRAG_MIME);
}

export function filesFromExternalDrop(event: ExternalFileDropLike): File[] {
  return Array.from(event.dataTransfer?.files ?? []).filter(
    (file) => file.name.length > 0 || file.size > 0,
  );
}

function getTreeBasename(path: string): string {
  const stripped = stripTrailingSlash(path);
  const slash = stripped.lastIndexOf('/');
  const basename = slash === -1 ? stripped : stripped.slice(slash + 1);
  return path.endsWith('/') ? `${basename}/` : basename;
}

export function stripTrailingSlash(path: string): string {
  return path.endsWith('/') ? path.slice(0, -1) : path;
}
