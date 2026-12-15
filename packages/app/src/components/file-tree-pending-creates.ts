import {
  fileEntryToTreePath,
  treeDirectoryPathToFolderPath,
  treeFilePathToDocName,
} from './file-tree-adapter';
import { heldTreeRows } from './file-tree-held-rows';
import { entryParentPath } from './file-tree-merge';
import { getFileExtension, hasSupportedDocumentExtension } from './file-tree-rename-validation';
import type { FileEntry } from './file-tree-utils';

export interface PendingTreeCreate {
  readonly kind: 'file' | 'folder';
  readonly treePath: string;
  readonly awaitingCreate?: true;
}

export interface HeldTreeCreate {
  moveTo(treePath: string): void;
  release(): void;
}

const creates = heldTreeRows<PendingTreeCreate>();

export function holdPendingTreeCreate(
  kind: 'file' | 'folder',
  treePath: string,
  options: { readonly awaitingCreate?: true } = {},
): HeldTreeCreate {
  const row = creates.hold({ kind, treePath, ...options });
  return {
    moveTo(next) {
      row.update({ kind, treePath: next, ...options });
    },
    release() {
      row.release();
    },
  };
}

export function treePathsAwaitingCreate(rows: readonly PendingTreeCreate[]): string[] {
  return rows.flatMap((row) => (row.awaitingCreate === true ? [row.treePath] : []));
}

export function usePendingTreeCreates(): readonly PendingTreeCreate[] {
  return creates.useRows();
}

type FolderReread = (folderPath: string) => Promise<void>;

const folderRereads = new Set<FolderReread>();

export function onPendingCreatesNeedFolderReread(reread: FolderReread): () => void {
  folderRereads.add(reread);
  return () => {
    folderRereads.delete(reread);
  };
}

export async function releaseAfterFolderReread(
  row: HeldTreeCreate,
  treePath: string,
): Promise<void> {
  const folderPath = treeDirectoryPathToFolderPath(entryParentPath(treePath));
  await Promise.all([...folderRereads].map((reread) => reread(folderPath)));
  row.release();
}

function pendingEntry({ kind, treePath }: PendingTreeCreate): FileEntry {
  if (kind === 'folder')
    return { kind: 'folder', path: treeDirectoryPathToFolderPath(treePath), size: 0, modified: '' };
  const page = hasSupportedDocumentExtension(treePath);
  return {
    kind: 'document',
    docName: page ? treeFilePathToDocName(treePath) : treePath,
    docExt: page ? getFileExtension(treePath).toLowerCase() : '',
    size: 0,
    modified: '',
  };
}

interface PendingCreateRows {
  readonly documents: readonly FileEntry[];
  readonly pendingPaths: ReadonlySet<string>;
}

const NO_PENDING_PATHS: ReadonlySet<string> = new Set();

export function withPendingTreeCreates(
  listed: readonly FileEntry[],
  creates: readonly PendingTreeCreate[],
): PendingCreateRows {
  if (creates.length === 0) return { documents: listed, pendingPaths: NO_PENDING_PATHS };
  const listedPaths = new Set(listed.map(fileEntryToTreePath));
  const shown = creates.filter((create) => !listedPaths.has(create.treePath));
  if (shown.length === 0) return { documents: listed, pendingPaths: NO_PENDING_PATHS };
  return {
    documents: [...listed, ...shown.map(pendingEntry)],
    pendingPaths: new Set(shown.map((create) => create.treePath)),
  };
}
