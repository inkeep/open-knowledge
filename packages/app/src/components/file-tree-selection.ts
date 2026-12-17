import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import {
  isDocumentOverOpenByteLimit,
  TEXT_DOC_OPEN_BYTE_LIMIT,
} from '@inkeep/openknowledge-core/constants/document-open';
import {
  type InlineAssetMediaKind,
  isTextDocumentName,
  textFileYieldsToPageSibling,
} from '@inkeep/openknowledge-core/constants/upload';
import { assetTabId, docTabId } from '@/editor/editor-tabs';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { fileEntryToTreePath, findEntryByTreePath, stripTrailingSlash } from './file-tree-adapter';
import type { FileEntry } from './file-tree-utils';
import { isAssetEntry, isDocumentEntry, isFolderEntry } from './file-tree-utils';
import {
  configContentNavigationTarget,
  documentPathForNavigationTarget,
  type ResolvedNavigationTarget,
} from './navigation-targets';

interface FileTreeSelection {
  selectedFilePath: string | null;
  selectedFolderPath: string | null;
  navigationPath: string | null;
}

interface ResolveFileTreeSelectionOptions {
  isKnownDocument?: (documentPath: string) => boolean;
}

interface ResolveFileTreeSelectionActionOptions {
  readonly catalogDocuments?: boolean;
}

type FileTreeSelectionAction =
  | { kind: 'none'; reason?: 'unsupported-link' }
  | { kind: 'asset'; path: string; hash: string; mediaKind: InlineAssetMediaKind | null }
  | { kind: 'document'; path: string }
  | { kind: 'folder'; path: string };

function documentSelection(documentPath: string | null): FileTreeSelection {
  return {
    selectedFilePath: documentPath,
    selectedFolderPath: null,
    navigationPath: documentPath,
  };
}

export function resolveFileTreeSelection(
  activeTarget: ResolvedNavigationTarget | null,
  activePath: string | null,
  options: ResolveFileTreeSelectionOptions = {},
): FileTreeSelection {
  if (!activeTarget) {
    return documentSelection(activePath);
  }

  const targetPath = documentPathForNavigationTarget(activeTarget);
  if (activePath && targetPath !== activePath) {
    return documentSelection(activePath);
  }

  switch (activeTarget.kind) {
    case 'doc': {
      const documentPath = activePath ?? activeTarget.documentPath;
      return documentSelection(documentPath);
    }
    case 'large-file':
      return documentSelection(activeTarget.documentPath);
    case 'folder':
    case 'folder-index':
      return {
        selectedFilePath: null,
        selectedFolderPath: activeTarget.folderPath,
        navigationPath: activeTarget.folderPath,
      };
    case 'missing':
      if (activePath && options.isKnownDocument?.(activePath)) {
        return documentSelection(activePath);
      }
      return {
        selectedFilePath: null,
        selectedFolderPath: null,
        navigationPath: null,
      };
    case 'asset':
    case 'skill-file':
    case 'skills':
    case 'skill-preview':
      return {
        selectedFilePath: null,
        selectedFolderPath: null,
        navigationPath: null,
      };
  }
}

function listsDocument(entries: readonly FileEntry[]): (path: string) => boolean {
  return (path) => entries.some((item) => isDocumentEntry(item) && item.documentPath === path);
}

function assetSelection(entry: Extract<FileEntry, { kind: 'asset' }>): FileTreeSelectionAction {
  return {
    kind: 'asset',
    path: entry.path,
    hash: hashFromAssetPath(entry.path),
    mediaKind: entry.mediaKind,
  };
}

export function resolveFileTreeSelectionAction(
  selectedPath: string | undefined,
  entries: readonly FileEntry[],
  {
    catalogDocuments = brainCapabilities().textDocuments === 'catalog',
  }: ResolveFileTreeSelectionActionOptions = {},
): FileTreeSelectionAction {
  if (!selectedPath) return { kind: 'none' };

  const entry = findEntryByTreePath(selectedPath, entries);
  if (entry?.link?.unsupported) return { kind: 'none', reason: 'unsupported-link' };
  if (catalogDocuments && entry && isAssetEntry(entry)) {
    return assetSelection(entry);
  }
  const appPath = stripTrailingSlash(selectedPath);
  if (entry && isAssetEntry(entry)) {
    if (
      isTextDocumentName(entry.path) &&
      !textFileYieldsToPageSibling(entry.path, listsDocument(entries)) &&
      !(
        isEditableTextDocFile(entry.path) &&
        isDocumentOverOpenByteLimit(entry.size, TEXT_DOC_OPEN_BYTE_LIMIT)
      )
    ) {
      return { kind: 'document', path: entry.path };
    }
    return assetSelection(entry);
  }
  if (entry && isDocumentEntry(entry)) {
    return { kind: 'document', path: entry.documentPath };
  }

  if (selectedPath.endsWith('/')) {
    const hasFolderEntry = entries.some((item) => {
      if (isFolderEntry(item)) return item.path === appPath || item.path.startsWith(`${appPath}/`);
      const path = isAssetEntry(item) ? item.path : item.documentPath;
      return path.startsWith(`${appPath}/`);
    });
    if (!hasFolderEntry) return { kind: 'none' };
    return { kind: 'folder', path: appPath };
  }

  if (!entries.some((item) => isDocumentEntry(item) && item.documentPath === appPath)) {
    return { kind: 'none' };
  }

  return { kind: 'document', path: appPath };
}

export function treePathForDocument(
  path: string,
  entries: readonly FileEntry[],
  {
    catalogDocuments = brainCapabilities().textDocuments === 'catalog',
  }: ResolveFileTreeSelectionActionOptions = {},
): string {
  if (catalogDocuments || !isTextDocumentName(path) || listsDocument(entries)(path)) return path;
  const assetEntry = entries.find((item) => isAssetEntry(item) && item.path === path);
  return assetEntry === undefined ? path : fileEntryToTreePath(assetEntry);
}

export function previewTabIdForTreePath(
  treePath: string | undefined,
  entries: readonly FileEntry[],
  pages: ReadonlySet<string>,
): string | null {
  const action = resolveFileTreeSelectionAction(treePath, entries);
  if (action.kind === 'asset') return assetTabId(action.path);
  if (action.kind !== 'document') return null;
  const configTarget = configContentNavigationTarget(action.path, { pages });
  if (configTarget?.kind === 'asset') return assetTabId(configTarget.assetPath);
  if (configTarget?.kind === 'doc') return docTabId(configTarget.documentPath);
  return docTabId(action.path);
}
