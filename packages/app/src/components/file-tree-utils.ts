import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { isReservedConfigSegment } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import {
  type DocumentListEntry,
  knownAssetMediaKind,
  listedDocumentReferenceKind,
  listedUploadState,
} from '@inkeep/openknowledge-core/schemas/api';
import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { isHiddenPath, isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';

export interface FileTreeLink {
  readonly target: string;
  readonly broken: boolean;
  readonly unsupported?: boolean;
}

export interface DocumentEntry {
  kind: 'document';
  entryKey?: string;
  documentPath: string;
  docExt?: string;
  size: number;
  modified: string;
  isSymlink?: boolean;
  targetPath?: string | null;
  link?: FileTreeLink;
  localOnly?: never;
}

interface AssetEntry {
  kind: 'asset';
  entryKey?: string;
  path: string;
  treePath?: string;
  assetExt: string;
  mediaKind: InlineAssetMediaKind | null;
  size: number;
  modified: string;
  referencedBy?: string[];
  uploadState?: UploadListingState;
  link?: FileTreeLink;
  localOnly?: true;
}

export interface FolderEntry {
  kind: 'folder';
  entryKey?: string;
  path: string;
  size: number;
  modified: string;
  hasChildren?: boolean;
  isSymlink?: boolean;
  targetPath?: string | null;
  link?: FileTreeLink;
  localOnly?: true;
}

export type FileEntry = DocumentEntry | AssetEntry | FolderEntry;
export type DocEntry = DocumentEntry;

export function isAssetEntry(entry: FileEntry): entry is AssetEntry {
  return entry.kind === 'asset';
}

export function isDocumentEntry(entry: FileEntry): entry is DocumentEntry {
  return entry.kind === 'document';
}

export function isFolderEntry(entry: FileEntry): entry is FolderEntry {
  return entry.kind === 'folder';
}

export function toFileEntries(entries: readonly DocumentListEntry[]): FileEntry[] {
  const mapped: FileEntry[] = [];
  const droppedKinds: string[] = [];
  for (const entry of entries) {
    const kind = listedDocumentReferenceKind(entry.kind);
    switch (kind) {
      case 'document':
        if (entry.documentPath === undefined) {
          droppedKinds.push(entry.kind);
          break;
        }
        mapped.push({
          kind: 'document',
          documentPath: entry.documentPath,
          docExt: entry.docExt,
          size: entry.size ?? 0,
          modified: entry.modified ?? '',
          isSymlink: entry.isSymlink,
          targetPath: entry.targetPath,
        });
        break;
      case 'asset':
        if (entry.path === undefined || entry.assetExt === undefined) {
          droppedKinds.push(entry.kind);
          break;
        }
        mapped.push({
          kind: 'asset',
          path: entry.path,
          assetExt: entry.assetExt,
          mediaKind: knownAssetMediaKind(entry.mediaKind),
          size: entry.size ?? 0,
          modified: entry.modified ?? '',
          referencedBy: entry.referencedBy,
          ...uploadStateOf(entry.state),
        });
        break;
      case 'file':
        if (entry.path === undefined) {
          droppedKinds.push(entry.kind);
          break;
        }
        mapped.push({
          kind: 'asset',
          path: entry.path,
          assetExt: entry.assetExt ?? synthesizeFileAssetExt(entry.path),
          mediaKind: null,
          size: entry.size ?? 0,
          modified: entry.modified ?? '',
          referencedBy: [],
        });
        break;
      case 'folder':
        if (entry.path === undefined) {
          droppedKinds.push(entry.kind);
          break;
        }
        mapped.push({
          kind: 'folder',
          path: entry.path,
          size: entry.size ?? 0,
          modified: entry.modified ?? '',
          hasChildren: entry.hasChildren,
          isSymlink: entry.isSymlink,
          targetPath: entry.targetPath,
        });
        break;
      case 'symlink':
        break;
      default: {
        const _exhaustive: never = kind;
        break;
      }
    }
  }
  if (droppedKinds.length > 0) {
    console.warn(
      `[file-tree-utils] dropped ${droppedKinds.length} listing entries missing variant identity fields (kinds: ${[...new Set(droppedKinds)].join(', ')})`,
    );
  }
  return mapped;
}

export function uploadStateOf(state: string | undefined): Pick<AssetEntry, 'uploadState'> {
  const uploadState = listedUploadState(state);
  return uploadState === undefined ? {} : { uploadState };
}

export function synthesizeFileAssetExt(path: string): string {
  const basename = path.includes('/') ? (path.split('/').pop() ?? path) : path;
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex > 0 && dotIndex < basename.length - 1) {
    return basename.slice(dotIndex + 1).toLowerCase();
  }
  if (basename.startsWith('.') && basename.length > 1) return basename.slice(1).toLowerCase();
  return 'file';
}

export function computeAncestors(documentPath: string | null): string[] {
  if (!documentPath) return [];
  const segments = documentPath.split('/').filter(Boolean);
  const ancestors: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    ancestors.push(segments.slice(0, i).join('/'));
  }
  return ancestors;
}

export function defaultInitialDir(activePath: string | null): string {
  if (!activePath) return '';
  const slash = activePath.lastIndexOf('/');
  return slash > 0 ? activePath.slice(0, slash) : '';
}

interface TreeVisibility {
  showHiddenFiles?: boolean;
}

export function hasConfigPathSegment(ref: string): boolean {
  return ref.split('/').some(isReservedConfigSegment);
}

function failsHiddenFilesAxis(ref: string, showHiddenFiles: boolean): boolean {
  return !showHiddenFiles && (isProjectSkillBundlePath(ref) || isHiddenPath(ref));
}

export function filterVisibleEntries<
  T extends { documentPath?: string; path?: string; localOnly?: true },
>(entries: ReadonlyArray<T>, visibility: TreeVisibility = {}): T[] {
  const { showHiddenFiles = false } = visibility;
  return entries.filter((entry) => {
    const ref = entry.documentPath ?? entry.path ?? '';
    if (ref === '') return false;
    if (entry.localOnly) return showHiddenFiles;
    if (hasConfigPathSegment(ref)) return false;
    return !failsHiddenFilesAxis(ref, showHiddenFiles);
  });
}

export function isHiddenByHiddenFilesToggle(
  entry: { documentPath?: string; path?: string },
  showHiddenFiles: boolean,
): boolean {
  const ref = entry.documentPath ?? entry.path ?? '';
  if (ref === '' || isManagedArtifactRoom(ref) || hasConfigPathSegment(ref)) return false;
  return failsHiddenFilesAxis(ref, showHiddenFiles);
}
