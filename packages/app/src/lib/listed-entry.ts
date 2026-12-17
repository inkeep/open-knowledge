import {
  fileNameTitle,
  SUPPORTED_DOC_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/doc-extensions';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import {
  type DocumentItem,
  type DocumentListEntry,
  type FileEntry,
  type ListedFile,
  listedUploadState,
} from '@inkeep/openknowledge-core/schemas/api';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';

export function pageExtensionOf(path: string): string {
  const lower = path.toLowerCase();
  const extension = SUPPORTED_DOC_EXTENSIONS.find((candidate) => lower.endsWith(candidate));
  return extension === undefined ? '' : path.slice(path.length - extension.length);
}

export { fileNameTitle as pageLabelOf };

export function pageTitleOf(path: string): string {
  return fileNameTitle(path.slice(path.lastIndexOf('/') + 1));
}

export function isPagePath(path: string): boolean {
  return pageExtensionOf(path) !== '';
}

const UNLINKED = { isSymlink: false, targetPath: null } as const;

export function documentNameParts({
  path,
  documentType,
}: Pick<DocumentItem, 'path' | 'documentType'>) {
  return { documentPath: path, docExt: documentType === 'markdown' ? pageExtensionOf(path) : '' };
}

export function listedEntriesOf(items: readonly FileEntry[]): DocumentListEntry[] {
  return knownRows(items).map(listedEntryOf);
}

export function listedEntryOf(item: ListedFile): DocumentListEntry {
  switch (item.kind) {
    case 'document': {
      return {
        kind: 'document',
        ...documentNameParts(item),
        path: item.path,
        docId: item.id,
        size: item.size,
        ...UNLINKED,
        title: item.title,
        revision: item.version,
        modified: item.updatedAt,
        ...(item.executable ? { executable: true } : {}),
      };
    }
    case 'asset':
      return {
        kind: 'asset',
        path: item.path,
        docExt: '',
        assetExt: extensionOf(item.path),
        mediaKind: item.mediaKind,
        referencedBy: [],
        size: item.size,
        modified: item.updatedAt,
        ...UNLINKED,
        ...(item.status === 'complete'
          ? {
              assetId: item.id,
              assetClass: item.assetClass,
              executable: item.executable,
              ...(item.assetReason === null ? {} : { assetReason: item.assetReason }),
              ...(item.sha256 === null ? {} : { sha256: item.sha256 }),
              ...(item.etag === null ? {} : { etag: item.etag }),
            }
          : { state: listedUploadState(item.status) }),
      };
    case 'folder':
      return {
        kind: 'folder',
        folderId: item.id,
        path: item.path,
        docExt: '',
        ...UNLINKED,
        hasChildren: item.hasChildren,
      };
    case 'symlink':
      return {
        kind: 'symlink',
        path: item.path,
        docExt: '',
        isSymlink: true,
        targetPath: null,
        symlinkTarget: item.linkTarget,
        symlinkTargetKind: item.resolved?.kind ?? 'unknown',
        symlinkBroken: item.resolved === null,
      };
  }
}
