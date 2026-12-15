import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import {
  isDocumentOverOpenByteLimit,
  TEXT_DOC_OPEN_BYTE_LIMIT,
} from '@inkeep/openknowledge-core/constants/document-open';
import {
  type InlineAssetMediaKind,
  isTextDocumentName,
} from '@inkeep/openknowledge-core/constants/upload';
import { assetTabId, docTabId } from '@/editor/editor-tabs';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { hashFromAssetPath } from '@/lib/doc-hash';
import {
  docNameToTreePath,
  fileEntryToTreePath,
  findEntryByTreePath,
  treeFilePathToDocumentDocName,
  treePathToAppPath,
} from './file-tree-adapter';
import type { DocumentEntry, FileEntry } from './file-tree-utils';
import { isAssetEntry, isDocumentEntry, isFolderEntry } from './file-tree-utils';
import {
  configContentNavigationTarget,
  docNameForNavigationTarget,
  type ResolvedNavigationTarget,
} from './navigation-targets';

interface FileTreeSelection {
  selectedFilePath: string | null;
  selectedFolderPath: string | null;
  navigationPath: string | null;
}

interface ResolveFileTreeSelectionOptions {
  isKnownDocument?: (docName: string) => boolean;
}

interface ResolveFileTreeSelectionActionOptions {
  readonly catalogDocuments?: boolean;
}

type FileTreeSelectionAction =
  | { kind: 'none'; reason?: 'unsupported-link' }
  | { kind: 'asset'; path: string; hash: string; mediaKind: InlineAssetMediaKind | null }
  | { kind: 'document'; path: string }
  | { kind: 'folder'; path: string };

function documentSelection(docName: string | null): FileTreeSelection {
  return {
    selectedFilePath: docName,
    selectedFolderPath: null,
    navigationPath: docName,
  };
}

export function resolveFileTreeSelection(
  activeTarget: ResolvedNavigationTarget | null,
  activeDocName: string | null,
  options: ResolveFileTreeSelectionOptions = {},
): FileTreeSelection {
  if (!activeTarget) {
    return documentSelection(activeDocName);
  }

  const targetDocName = docNameForNavigationTarget(activeTarget);
  if (activeDocName && targetDocName !== activeDocName) {
    return documentSelection(activeDocName);
  }

  switch (activeTarget.kind) {
    case 'doc': {
      const docName = activeDocName ?? activeTarget.docName;
      return documentSelection(docName);
    }
    case 'large-file':
      return documentSelection(activeTarget.docName);
    case 'folder':
    case 'folder-index':
      return {
        selectedFilePath: null,
        selectedFolderPath: activeTarget.folderPath,
        navigationPath: activeTarget.folderPath,
      };
    case 'missing':
      if (activeDocName && options.isKnownDocument?.(activeDocName)) {
        return documentSelection(activeDocName);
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

function assetSelection(entry: Extract<FileEntry, { kind: 'asset' }>): FileTreeSelectionAction {
  return {
    kind: 'asset',
    path: entry.path,
    hash: hashFromAssetPath(entry.path),
    mediaKind: entry.mediaKind,
  };
}

function namesListedDocument(path: string, entries: readonly FileEntry[]): boolean {
  return entries.some((item) => isDocumentEntry(item) && item.docName === path);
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
  const appPath = treePathToAppPath(selectedPath);
  const documentDocName = selectedPath.endsWith('/')
    ? appPath
    : treeFilePathToDocumentDocName(selectedPath, entries);
  if (documentDocName !== appPath) {
    return { kind: 'document', path: documentDocName };
  }
  if (entry && isAssetEntry(entry)) {
    if (
      isTextDocumentName(entry.path) &&
      !namesListedDocument(entry.path, entries) &&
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
    return { kind: 'document', path: entry.docName };
  }

  if (selectedPath.endsWith('/')) {
    const hasFolderEntry = entries.some((item) => {
      if (isFolderEntry(item)) return item.path === appPath || item.path.startsWith(`${appPath}/`);
      const path = isAssetEntry(item) ? item.path : item.docName;
      return path.startsWith(`${appPath}/`);
    });
    if (!hasFolderEntry) return { kind: 'none' };
    return { kind: 'folder', path: appPath };
  }

  if (!entries.some((item) => isDocumentEntry(item) && item.docName === appPath)) {
    return { kind: 'none' };
  }

  return { kind: 'document', path: appPath };
}

export function treePathForDocument(
  docName: string,
  entries: readonly FileEntry[],
  {
    catalogDocuments = brainCapabilities().textDocuments === 'catalog',
  }: ResolveFileTreeSelectionActionOptions = {},
): string {
  const documentEntry = entries.find(
    (item): item is DocumentEntry => isDocumentEntry(item) && item.docName === docName,
  );
  if (documentEntry) return docNameToTreePath(docName, documentEntry.docExt);
  if (!catalogDocuments && isTextDocumentName(docName)) {
    const assetEntry = entries.find((item) => isAssetEntry(item) && item.path === docName);
    if (assetEntry) return fileEntryToTreePath(assetEntry);
  }
  return docNameToTreePath(docName);
}

export function previewTabIdForTreePath(
  treePath: string | undefined,
  entries: readonly FileEntry[],
  pages: ReadonlySet<string>,
): string | null {
  const action = resolveFileTreeSelectionAction(treePath, entries);
  if (action.kind === 'asset') return assetTabId(action.path);
  if (action.kind !== 'document') return null;
  const docEntry = entries.find(
    (item): item is DocumentEntry => isDocumentEntry(item) && item.docName === action.path,
  );
  const configTarget = configContentNavigationTarget(action.path, {
    pages,
    docExt: docEntry?.docExt,
  });
  if (configTarget?.kind === 'asset') return assetTabId(configTarget.assetPath);
  if (configTarget?.kind === 'doc') return docTabId(configTarget.docName);
  return docTabId(action.path);
}
