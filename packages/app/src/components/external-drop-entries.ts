export const MAX_FILES_PER_DROP = 100;
export const MAX_BYTES_PER_DROP = 500 * 1024 * 1024;

export type DroppedRoot =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'folder'; readonly entry: FileSystemDirectoryEntry };

export interface DroppedFile {
  readonly file: File;
  readonly folders: readonly string[];
}

export type CollectedDrop =
  | { readonly kind: 'too-many-files' }
  | {
      readonly kind: 'read';
      readonly files: readonly DroppedFile[];
      readonly unreadableFiles: readonly string[];
      readonly unreadableFolders: readonly string[];
    };

type ListedFile =
  | DroppedFile
  | { readonly entry: FileSystemFileEntry; readonly folders: readonly string[] };

const TOO_MANY_FILES = { kind: 'too-many-files' } as const;

const isSkippedEntryName = (name: string): boolean => name.startsWith('.');

const isDroppedFile = (file: File): boolean => file.name.length > 0 || file.size > 0;

const isDirectoryEntry = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry =>
  entry.isDirectory;

const isFileEntry = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile;

export function captureExternalDrop(dataTransfer: DataTransfer): readonly DroppedRoot[] {
  const roots: DroppedRoot[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry();
    if (entry && isDirectoryEntry(entry)) {
      roots.push({ kind: 'folder', entry });
      continue;
    }
    const file = item.getAsFile();
    if (file && isDroppedFile(file)) roots.push({ kind: 'file', file });
  }
  return roots;
}

const readBatch = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
  new Promise((resolve, reject) => reader.readEntries(resolve, reject));

const readFile = (entry: FileSystemFileEntry): Promise<File> =>
  new Promise((resolve, reject) => entry.file(resolve, reject));

export async function collectDroppedFiles(
  roots: readonly DroppedRoot[],
  { maxFiles }: { readonly maxFiles: number },
): Promise<CollectedDrop> {
  const listed: ListedFile[] = [];
  const unreadableFolders: string[] = [];
  let counted = 0;

  const list = async (
    directory: FileSystemDirectoryEntry,
    parents: readonly string[],
  ): Promise<boolean> => {
    const folders = [...parents, directory.name];
    const reader = directory.createReader();
    const children: FileSystemEntry[] = [];
    try {
      for (let batch = await readBatch(reader); batch.length > 0; batch = await readBatch(reader)) {
        for (const child of batch) {
          if (isSkippedEntryName(child.name)) continue;
          children.push(child);
          if (isFileEntry(child)) counted += 1;
        }
        if (counted > maxFiles) return false;
      }
    } catch {
      unreadableFolders.push(folders.join('/'));
      return true;
    }
    for (const child of children) {
      if (isDirectoryEntry(child)) {
        if (!(await list(child, folders))) return false;
      } else if (isFileEntry(child)) {
        listed.push({ entry: child, folders });
      }
    }
    return true;
  };

  for (const root of roots) {
    if (root.kind === 'folder') {
      if (!(await list(root.entry, []))) return TOO_MANY_FILES;
      continue;
    }
    listed.push({ file: root.file, folders: [] });
    counted += 1;
    if (counted > maxFiles) return TOO_MANY_FILES;
  }

  const files: DroppedFile[] = [];
  const unreadableFiles: string[] = [];
  for (const item of listed) {
    if ('file' in item) {
      files.push(item);
      continue;
    }
    try {
      files.push({ file: await readFile(item.entry), folders: item.folders });
    } catch {
      unreadableFiles.push([...item.folders, item.entry.name].join('/'));
    }
  }
  return { kind: 'read', files, unreadableFiles, unreadableFolders };
}

export type DropRefusal =
  | { readonly kind: 'too-many-files' }
  | { readonly kind: 'file-too-large'; readonly path: string; readonly maxFileBytes: number }
  | { readonly kind: 'too-large-in-total'; readonly totalBytes: number };

export function refuseDrop(
  files: readonly DroppedFile[],
  maxFileBytes: number,
): DropRefusal | null {
  const oversized = files.find(({ file }) => file.size > maxFileBytes);
  if (oversized !== undefined)
    return {
      kind: 'file-too-large',
      path: [...oversized.folders, oversized.file.name].join('/'),
      maxFileBytes,
    };
  const totalBytes = files.reduce((sum, { file }) => sum + file.size, 0);
  if (totalBytes > MAX_BYTES_PER_DROP) return { kind: 'too-large-in-total', totalBytes };
  return null;
}
