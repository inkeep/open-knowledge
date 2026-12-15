import type { DocumentPath } from '@inkeep/openknowledge-core';
import type { LocalNamespaceChange } from '@inkeep/openknowledge-local-brain';
import {
  isReservedForUserTree,
  isSafeDocName,
  loadRemovedDocsJournal,
  type PinoLogger,
  RecentlyRemovedDocs,
  saveRemovedDocsJournal,
} from '@inkeep/openknowledge-server';

const RENAMED_ON_DISK_LIMIT = 10_000;

export interface FolderRemovedDocs {
  readonly cache: RecentlyRemovedDocs;
  noteChange(change: LocalNamespaceChange): void;
  renamedOnDiskTo(path: DocumentPath): DocumentPath | undefined;
  restore(isNamed: (path: DocumentPath) => boolean): void;
  forget(path: DocumentPath): void;
  saveNotedChanges(): void;
  flush(): void;
  discard(): void;
}

export function openFolderRemovedDocs(brainDir: string, log: PinoLogger): FolderRemovedDocs {
  let saveQueued = false;
  let restored = false;
  let closed = false;
  let changedBeforeRestore = false;
  let noting = false;
  let notedUnsaved = false;
  const save = (): void => {
    notedUnsaved = false;
    try {
      saveRemovedDocsJournal(brainDir, cache.entries());
    } catch (error) {
      log.warn({ err: error }, '[removed-docs-journal] failed to persist removal journal');
    }
  };
  const saveBeforeNextAwait = (): void => {
    if (closed) return;
    if (!restored) {
      changedBeforeRestore = true;
      return;
    }
    if (noting) {
      notedUnsaved = true;
      return;
    }
    if (saveQueued) return;
    saveQueued = true;
    queueMicrotask(() => {
      saveQueued = false;
      if (!closed) save();
    });
  };
  const cache = new RecentlyRemovedDocs(undefined, { onMutate: saveBeforeNextAwait });
  const renamedOnDisk = new Map<DocumentPath, DocumentPath>();
  const forgotten = new Set<DocumentPath>();
  const applyChange = (change: LocalNamespaceChange) => {
    switch (change.kind) {
      case 'renamed':
        if (!isReservedForUserTree(change.from)) {
          cache.setRenamed(change.from, change.to);
          renamedOnDisk.delete(change.from);
          renamedOnDisk.set(change.from, change.to);
          const oldest = renamedOnDisk.keys().next();
          if (renamedOnDisk.size > RENAMED_ON_DISK_LIMIT && !oldest.done)
            renamedOnDisk.delete(oldest.value);
        }
        if (!isReservedForUserTree(change.to)) {
          cache.delete(change.to);
          renamedOnDisk.delete(change.to);
        }
        return;
      case 'created':
        if (!isReservedForUserTree(change.path)) {
          cache.delete(change.path);
          renamedOnDisk.delete(change.path);
        }
        return;
      case 'deleted':
        if (isReservedForUserTree(change.path)) return;
        if (cache.peek(change.path)?.kind !== 'renamed') cache.setDeleted(change.path);
        return;
      default: {
        const exhaustive: never = change;
        return exhaustive;
      }
    }
  };
  return {
    cache,
    noteChange(change) {
      noting = true;
      try {
        applyChange(change);
      } finally {
        noting = false;
      }
    },
    renamedOnDiskTo(path) {
      const movedTo = renamedOnDisk.get(path);
      if (movedTo === undefined) return undefined;
      const entry = cache.peek(path);
      if (entry?.kind !== 'renamed' || entry.newDocName !== movedTo) {
        renamedOnDisk.delete(path);
        return undefined;
      }
      return cache.renamedTo(path);
    },
    restore(isNamed) {
      const changed = changedBeforeRestore;
      for (const [path, entry] of loadRemovedDocsJournal(brainDir)) {
        if (isReservedForUserTree(path) || !isSafeDocName(path)) continue;
        if (cache.has(path) || isNamed(path)) continue;
        if (entry.kind === 'deleted' && forgotten.has(path)) continue;
        cache.restore(path, entry);
      }
      restored = true;
      if (changed) saveBeforeNextAwait();
    },
    forget(path) {
      if (closed || cache.peek(path)?.kind === 'renamed') return;
      if (!restored) {
        forgotten.add(path);
        changedBeforeRestore = true;
        return;
      }
      if (cache.peek(path) === undefined) return;
      saveRemovedDocsJournal(
        brainDir,
        cache.entries().filter(([entryPath]) => entryPath !== path),
      );
      cache.delete(path);
    },
    saveNotedChanges() {
      if (!closed && notedUnsaved) save();
    },
    flush() {
      if (closed) return;
      closed = true;
      if (restored) saveRemovedDocsJournal(brainDir, cache.entries());
    },
    discard() {
      closed = true;
    },
  };
}
