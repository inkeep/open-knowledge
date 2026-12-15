import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  DuplicatePathSuccess,
  PublicDuplicatePathSuccessSchema,
  RenamedAssetMapping,
  RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import type { z } from 'zod';
import {
  docNameToTreePath,
  resolveExtensionlessAssetPath,
  treeFilePathToDocName,
} from '@/components/file-tree-adapter';
import {
  getFileExtension,
  hasSupportedDocumentExtension,
} from '@/components/file-tree-rename-validation';
import {
  type FileEntry,
  isAssetEntry,
  isDocumentEntry,
  isFolderEntry,
  synthesizeFileAssetExt,
} from '@/components/file-tree-utils';

export type { RenamedAssetMapping, RenamedDocMapping };

export interface RenamedFolderMapping {
  fromPath: string;
  toPath: string;
}

export interface RenamedDocExtensionMapping {
  toDocName: string;
  docExt: string;
  path?: DocumentPath;
}

interface FileTreeTargetBase {
  path: string;
  name: string;
}

export type FileTreeTarget =
  | (FileTreeTargetBase & { kind: 'folder'; docExt?: undefined })
  | (FileTreeTargetBase & {
      kind: 'file';
      docExt?: string;
    })
  | (FileTreeTargetBase & { kind: 'asset'; docExt?: undefined });

export type FileTargetIdentity =
  | { readonly id: string; readonly symlinkId?: undefined }
  | { readonly symlinkId: string; readonly id?: undefined }
  | Record<string, never>;

export type FileTreeDeleteTarget = FileTreeTarget & { readonly identity?: FileTargetIdentity };

const ENTRY_KEY_PREFIX = { folder: 'folder:', file: 'doc:', asset: 'asset:' } as const;
const SYMLINK_KEY_PREFIX = 'symlink:';

function identityOfEntryKey(
  kind: FileTreeTarget['kind'],
  entryKey: string | undefined,
): FileTargetIdentity {
  if (entryKey === undefined) return {};
  if (entryKey.startsWith(SYMLINK_KEY_PREFIX))
    return { symlinkId: entryKey.slice(SYMLINK_KEY_PREFIX.length) };
  const prefix = ENTRY_KEY_PREFIX[kind];
  return entryKey.startsWith(prefix) ? { id: entryKey.slice(prefix.length) } : {};
}

export function entryIdentity(entry: FileEntry | undefined): FileTargetIdentity {
  if (entry === undefined) return {};
  const kind = isFolderEntry(entry) ? 'folder' : isDocumentEntry(entry) ? 'file' : 'asset';
  return identityOfEntryKey(kind, entry.entryKey);
}

export function targetIdentity(
  target: Pick<FileTreeTarget, 'kind' | 'path' | 'docExt'>,
  documents: readonly FileEntry[],
): FileTargetIdentity {
  const entry = documents.find((candidate) =>
    target.kind === 'folder'
      ? isFolderEntry(candidate) && candidate.path === target.path
      : target.kind === 'file'
        ? isDocumentEntry(candidate) &&
          candidate.docName === target.path &&
          (target.docExt === undefined ||
            docNameToTreePath(candidate.docName, candidate.docExt) ===
              docNameToTreePath(target.path, target.docExt))
        : isAssetEntry(candidate) && candidate.path === target.path,
  );
  return identityOfEntryKey(target.kind, entry?.entryKey);
}

export function normalizeRenameValue(_kind: FileTreeTarget['kind'], value: string): string {
  return value.trim();
}

export function isValidNodeName(value: string): boolean {
  return (
    !['', '.', '..'].includes(value) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\x00')
  );
}

export function buildRenamedNodePath(target: FileTreeTarget, nextName: string): string {
  const normalizedName = normalizeRenameValue(target.kind, nextName);
  const segments = target.path.split('/');
  segments[segments.length - 1] = normalizedName;
  return segments.join('/');
}

export function applyRenameToDocuments(
  documents: FileEntry[],
  renamed: RenamedDocMapping[],
  renamedFolders: RenamedFolderMapping[] = [],
  renamedAssets: RenamedAssetMapping[] = [],
  renamedDocExtensions: RenamedDocExtensionMapping[] = [],
): FileEntry[] {
  if (
    renamed.length === 0 &&
    renamedFolders.length === 0 &&
    renamedAssets.length === 0 &&
    renamedDocExtensions.length === 0
  ) {
    return documents;
  }
  const renamedMap = new Map(renamed.map((entry) => [entry.fromDocName, entry.toDocName]));
  const renamedDocExtMap = new Map(
    renamedDocExtensions.map((entry) => [entry.toDocName, entry.docExt]),
  );
  const renamedAssetMap = new Map(renamedAssets.map((entry) => [entry.fromPath, entry.toPath]));
  return documents.map((entry) => {
    if (isDocumentEntry(entry)) {
      const assetPath = renamedAssetMap.get(docNameToTreePath(entry.docName, entry.docExt));
      if (assetPath) {
        const assetExt = synthesizeFileAssetExt(assetPath);
        return {
          kind: 'asset',
          path: assetPath,
          assetExt,
          mediaKind: storedAssetMediaKind({ assetClass: undefined, name: assetPath }),
          size: entry.size,
          modified: entry.modified,
          referencedBy: [],
        };
      }
      const docName =
        renamedMap.get(entry.docName) ?? remapPathForFolderRenames(entry.docName, renamedFolders);
      return {
        ...entry,
        docName,
        docExt: renamedDocExtMap.get(docName) ?? entry.docExt,
      };
    }
    if (isFolderEntry(entry)) {
      return {
        ...entry,
        path: remapPathForFolderRenames(entry.path, renamedFolders),
      };
    }
    if (isAssetEntry(entry)) {
      const renamedAssetPath = renamedAssetMap.get(entry.path);
      if (renamedAssetPath && hasSupportedDocumentExtension(renamedAssetPath)) {
        return {
          kind: 'document',
          docName: treeFilePathToDocName(renamedAssetPath),
          docExt: getFileExtension(renamedAssetPath),
          size: entry.size,
          modified: entry.modified,
        };
      }
      return {
        ...entry,
        path: renamedAssetPath ?? remapPathForFolderRenames(entry.path, renamedFolders),
      };
    }
    return entry;
  });
}

export function applyDeleteToDocuments(
  documents: FileEntry[],
  deletedDocNames: string[],
  deletedFolderPath?: string,
  deletedAssetPaths: string[] = [],
): FileEntry[] {
  if (deletedDocNames.length === 0 && !deletedFolderPath && deletedAssetPaths.length === 0) {
    return documents;
  }
  const deleted = new Set(deletedDocNames);
  const deletedAssets = new Set(deletedAssetPaths);
  return documents.filter((entry) => {
    if (isDocumentEntry(entry)) {
      return (
        !deleted.has(entry.docName) &&
        (deletedFolderPath === undefined || !entry.docName.startsWith(`${deletedFolderPath}/`))
      );
    }
    if (isFolderEntry(entry)) {
      return !isPathInsideFolder(entry.path, deletedFolderPath);
    }
    if (isAssetEntry(entry)) {
      return !deletedAssets.has(entry.path) && !isPathInsideFolder(entry.path, deletedFolderPath);
    }
    return true;
  });
}

export function canonicalizeAssetTargetForDelete<Target extends FileTreeTarget>(
  target: Target,
  documents: readonly FileEntry[],
): Target {
  if (target.kind !== 'asset') return target;
  if (documents.some((entry) => isAssetEntry(entry) && entry.path === target.path)) return target;

  const path = resolveExtensionlessAssetPath(target.path, documents);
  if (!path) return target;

  return {
    ...target,
    path,
    name: path.split('/').pop() ?? path,
  };
}

export function knownPathKind(kind: string): DuplicatePathSuccess['kind'] | null {
  return kind === 'file' || kind === 'folder' || kind === 'asset' ? kind : null;
}

export function applyDuplicateToDocuments(
  documents: FileEntry[],
  target: FileTreeTarget,
  duplicate: z.input<typeof PublicDuplicatePathSuccessSchema>,
  modified = new Date().toISOString(),
): FileEntry[] {
  let changed = false;
  const next = [...documents];
  const addEntry = (entry: FileEntry) => {
    if (next.some((current) => entriesMatch(current, entry))) return;
    next.push(entry);
    changed = true;
  };

  if (duplicate.kind === 'file') {
    const source = documents.find(
      (entry): entry is Extract<FileEntry, { kind: 'document' }> =>
        isDocumentEntry(entry) && entry.docName === target.path,
    );
    addEntry({
      kind: 'document',
      docName: duplicate.path,
      docExt: source?.docExt ?? target.docExt,
      size: source?.size ?? 0,
      modified,
    });
    return changed ? next : documents;
  }

  if (duplicate.kind === 'asset') {
    const source = documents.find(
      (entry): entry is Extract<FileEntry, { kind: 'asset' }> =>
        isAssetEntry(entry) && entry.path === target.path,
    );
    const derivedExt = getFileExtension(duplicate.path).toLowerCase().replace(/^\./, '');
    addEntry({
      kind: 'asset',
      path: duplicate.path,
      assetExt: source?.assetExt ?? derivedExt,
      mediaKind: source
        ? source.mediaKind
        : storedAssetMediaKind({ assetClass: undefined, name: duplicate.path }),
      size: source?.size ?? 0,
      modified,
      referencedBy: [],
    });
    return changed ? next : documents;
  }

  const sourceFolder = documents.find(
    (entry): entry is Extract<FileEntry, { kind: 'folder' }> =>
      isFolderEntry(entry) && entry.path === target.path,
  );
  addEntry({
    kind: 'folder',
    path: duplicate.path,
    ...(duplicate.folderId !== undefined ? { entryKey: `folder:${duplicate.folderId}` } : {}),
    hasChildren: duplicate.hasChildren,
    size: sourceFolder?.size ?? 0,
    modified,
  });

  return changed ? next : documents;
}

export function remapActiveDocName(
  activeDocName: string | null,
  renamed: RenamedDocMapping[],
): string | null {
  if (!activeDocName) return null;
  return renamed.find((entry) => entry.fromDocName === activeDocName)?.toDocName ?? activeDocName;
}

function remapPathForFolderRenames(path: string, renamedFolders: RenamedFolderMapping[]): string {
  for (const { fromPath, toPath } of renamedFolders) {
    if (path === fromPath) return toPath;
    if (path.startsWith(`${fromPath}/`)) return `${toPath}${path.slice(fromPath.length)}`;
  }
  return path;
}

function entriesMatch(left: FileEntry, right: FileEntry): boolean {
  if (isDocumentEntry(left) && isDocumentEntry(right)) return left.docName === right.docName;
  if (isFolderEntry(left) && isFolderEntry(right)) return left.path === right.path;
  if (isAssetEntry(left) && isAssetEntry(right)) return left.path === right.path;
  return false;
}

function isPathInsideFolder(path: string, folderPath: string | undefined): boolean {
  return !!folderPath && (path === folderPath || path.startsWith(`${folderPath}/`));
}
