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
  renamedOnDiskTo(name: string): string | undefined;
  restore(isNamed: (name: string) => boolean): void;
  forget(name: string): void;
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
  const renamedOnDisk = new Map<string, string>();
  const forgotten = new Set<string>();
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
        if (!isReservedForUserTree(change.name)) {
          cache.delete(change.name);
          renamedOnDisk.delete(change.name);
        }
        return;
      case 'deleted':
        if (isReservedForUserTree(change.name)) return;
        if (cache.peek(change.name)?.kind !== 'renamed') cache.setDeleted(change.name);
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
    renamedOnDiskTo(name) {
      const movedTo = renamedOnDisk.get(name);
      if (movedTo === undefined) return undefined;
      const entry = cache.peek(name);
      if (entry?.kind !== 'renamed' || entry.newDocName !== movedTo) {
        renamedOnDisk.delete(name);
        return undefined;
      }
      return cache.renamedTo(name);
    },
    restore(isNamed) {
      const changed = changedBeforeRestore;
      for (const [name, entry] of loadRemovedDocsJournal(brainDir)) {
        if (isReservedForUserTree(name) || !isSafeDocName(name)) continue;
        if (cache.has(name) || isNamed(name)) continue;
        if (entry.kind === 'deleted' && forgotten.has(name)) continue;
        cache.restore(name, entry);
      }
      restored = true;
      if (changed) saveBeforeNextAwait();
    },
    forget(name) {
      if (closed || cache.peek(name)?.kind === 'renamed') return;
      if (!restored) {
        forgotten.add(name);
        changedBeforeRestore = true;
        return;
      }
      if (cache.peek(name) === undefined) return;
      saveRemovedDocsJournal(
        brainDir,
        cache.entries().filter(([entryName]) => entryName !== name),
      );
      cache.delete(name);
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
