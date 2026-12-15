import {
  type DocumentItem,
  type DocumentListEntry,
  type FileEntry,
  listedUploadState,
} from '@inkeep/openknowledge-core/schemas/api';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';

import { type ListedDocumentName, listedDocumentNamer } from './listed-document-names.ts';

const PAGE_EXTENSIONS = ['.md', '.mdx'] as const;

export function pageExtensionOf(path: string): string {
  const lower = path.toLowerCase();
  const extension = PAGE_EXTENSIONS.find((candidate) => lower.endsWith(candidate));
  return extension === undefined ? '' : path.slice(path.length - extension.length);
}

const UNLINKED = { isSymlink: false, canonicalDocName: null, targetPath: null } as const;

export function documentNameParts({
  path,
  documentType,
}: Pick<DocumentItem, 'path' | 'documentType'>) {
  const docExt = documentType === 'markdown' ? pageExtensionOf(path) : '';
  return { docName: path.slice(0, path.length - docExt.length), docExt };
}

export function listedEntriesOf(items: readonly FileEntry[]): DocumentListEntry[] {
  const name = listedDocumentNamer(items.filter((item) => item.kind === 'document'));
  return items.map((item) => toEntry(item, name));
}

export function listedEntryOf(item: FileEntry): DocumentListEntry {
  return toEntry(item, documentNameParts);
}

function toEntry(
  item: FileEntry,
  name: (item: DocumentItem) => ListedDocumentName,
): DocumentListEntry {
  switch (item.kind) {
    case 'document': {
      return {
        kind: 'document',
        ...name(item),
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
        canonicalDocName: null,
        targetPath: null,
        symlinkTarget: item.linkTarget,
        symlinkTargetKind: item.resolved?.kind ?? 'unknown',
        symlinkBroken: item.resolved === null,
      };
  }
}
