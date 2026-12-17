import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import type {
  DuplicatePathSuccess,
  PublicDuplicatePathSuccessSchema,
  RenamedAssetMapping,
  RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import type { z } from 'zod';
import { resolveExtensionlessAssetPath } from '@/components/file-tree-adapter';
import { getFileExtension } from '@/components/file-tree-rename-validation';
import {
  type FileEntry,
  isAssetEntry,
  isDocumentEntry,
  isFolderEntry,
  synthesizeFileAssetExt,
} from '@/components/file-tree-utils';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';

export type { RenamedAssetMapping, RenamedDocMapping };

export interface RenamedFolderMapping {
  fromPath: string;
  toPath: string;
}

export interface FileTreeTarget {
  kind: 'folder' | 'file' | 'asset';
  path: string;
  name: string;
}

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
  target: Pick<FileTreeTarget, 'kind' | 'path'>,
  documents: readonly FileEntry[],
): FileTargetIdentity {
  const entry = documents.find((candidate) =>
    target.kind === 'folder'
      ? isFolderEntry(candidate) && candidate.path === target.path
      : target.kind === 'file'
        ? isDocumentEntry(candidate) && candidate.documentPath === target.path
        : isAssetEntry(candidate) && candidate.path === target.path,
  );
  return identityOfEntryKey(target.kind, entry?.entryKey);
}

export function applyRenameToDocuments(
  documents: FileEntry[],
  renamed: RenamedDocMapping[],
  renamedFolders: RenamedFolderMapping[] = [],
  renamedAssets: RenamedAssetMapping[] = [],
): FileEntry[] {
  if (renamed.length === 0 && renamedFolders.length === 0 && renamedAssets.length === 0) {
    return documents;
  }
  const renamedMap = new Map(renamed.map((entry) => [entry.fromPath, entry.toPath]));
  const renamedAssetMap = new Map(renamedAssets.map((entry) => [entry.fromPath, entry.toPath]));
  return documents.map((entry) => {
    if (isDocumentEntry(entry)) {
      const assetPath = renamedAssetMap.get(entry.documentPath);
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
      const toPath =
        renamedMap.get(entry.documentPath) ??
        remapPathForFolderRenames(entry.documentPath, renamedFolders);
      return toPath === entry.documentPath
        ? entry
        : { ...entry, documentPath: toPath, docExt: pageExtensionOf(toPath) };
    }
    if (isFolderEntry(entry)) {
      return {
        ...entry,
        path: remapPathForFolderRenames(entry.path, renamedFolders),
      };
    }
    if (isAssetEntry(entry)) {
      const renamedAssetPath = renamedAssetMap.get(entry.path);
      if (renamedAssetPath && isPagePath(renamedAssetPath)) {
        return {
          kind: 'document',
          documentPath: renamedAssetPath,
          docExt: pageExtensionOf(renamedAssetPath),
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
  deletedPaths: string[],
  deletedFolderPath?: string,
  deletedAssetPaths: string[] = [],
): FileEntry[] {
  if (deletedPaths.length === 0 && !deletedFolderPath && deletedAssetPaths.length === 0) {
    return documents;
  }
  const deleted = new Set(deletedPaths);
  const deletedAssets = new Set(deletedAssetPaths);
  return documents.filter((entry) => {
    if (isDocumentEntry(entry)) {
      return (
        !deleted.has(entry.documentPath) &&
        (deletedFolderPath === undefined || !entry.documentPath.startsWith(`${deletedFolderPath}/`))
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
        isDocumentEntry(entry) && entry.documentPath === target.path,
    );
    addEntry({
      kind: 'document',
      documentPath: duplicate.path,
      docExt: pageExtensionOf(duplicate.path),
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

export function remapActivePath(
  activePath: string | null,
  renamed: RenamedDocMapping[],
): string | null {
  if (!activePath) return null;
  return renamed.find((entry) => entry.fromPath === activePath)?.toPath ?? activePath;
}

function remapPathForFolderRenames(path: string, renamedFolders: RenamedFolderMapping[]): string {
  for (const { fromPath, toPath } of renamedFolders) {
    if (path === fromPath) return toPath;
    if (path.startsWith(`${fromPath}/`)) return `${toPath}${path.slice(fromPath.length)}`;
  }
  return path;
}

function entriesMatch(left: FileEntry, right: FileEntry): boolean {
  if (isDocumentEntry(left) && isDocumentEntry(right))
    return left.documentPath === right.documentPath;
  if (isFolderEntry(left) && isFolderEntry(right)) return left.path === right.path;
  if (isAssetEntry(left) && isAssetEntry(right)) return left.path === right.path;
  return false;
}

function isPathInsideFolder(path: string, folderPath: string | undefined): boolean {
  return !!folderPath && (path === folderPath || path.startsWith(`${folderPath}/`));
}
