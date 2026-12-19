type FakeEntry = FileSystemFileEntry | FileSystemDirectoryEntry;

export function fileEntry(
  file: File,
  { onRead = () => {} }: { readonly onRead?: () => void } = {},
): FileSystemFileEntry {
  const entry = {
    name: file.name,
    isFile: true,
    isDirectory: false,
    file: (resolve: (file: File) => void) => {
      onRead();
      queueMicrotask(() => resolve(file));
    },
  };
  return entry as unknown as FileSystemFileEntry;
}

export function unreadableFileEntry(name: string): FileSystemFileEntry {
  const entry = {
    name,
    isFile: true,
    isDirectory: false,
    file: (_resolve: unknown, reject: (error: Error) => void) =>
      queueMicrotask(() => reject(new DOMException('gone', 'NotFoundError'))),
  };
  return entry as unknown as FileSystemFileEntry;
}

export function dirEntry(
  name: string,
  children: readonly FakeEntry[],
  {
    batchSize = 100,
    readError = false,
    readsAfter = Promise.resolve(),
    onRead = () => {},
  }: {
    readonly batchSize?: number;
    readonly readError?: boolean;
    readonly readsAfter?: Promise<void>;
    readonly onRead?: () => void;
  } = {},
): FileSystemDirectoryEntry {
  const entry = {
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let cursor = 0;
      return {
        readEntries: (resolve: (batch: FakeEntry[]) => void, reject: (error: Error) => void) => {
          onRead();
          void readsAfter.then(() => {
            if (readError) {
              reject(new DOMException('denied', 'NotReadableError'));
              return;
            }
            const batch = children.slice(cursor, cursor + batchSize);
            cursor += batch.length;
            resolve(batch);
          });
        },
      };
    },
  };
  return entry as unknown as FileSystemDirectoryEntry;
}
