import { storageName } from '@inkeep/openknowledge-core/names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { pageBrain, shownBrainStorageScope } from '@/lib/storage-scope';

export interface CancelledImportEntry {
  keep(): void;
  forget(): void;
}

export interface CancelledImportJournal {
  sent(id: string, path: string): CancelledImportEntry | undefined;
}

export interface LeftCancelledImports {
  readonly journal: string;
  readonly paths: readonly string[];
  dismiss(): Promise<void>;
}

interface StoredImport {
  readonly id: string;
  readonly path: string;
}

interface Journal {
  readonly item: StoredItem;
  readonly lock: string;
}

const CANCELLED_IMPORTS_BASE = 'cancelled-imports-v1';
const CANCELLED_IMPORTS_LOCK_BASE = 'cancelled-imports-lock-v1';

export const CANCELLED_IMPORTS_KEPT = 50;

function shownCloudBrainJournal(): Journal | undefined {
  const shown = pageBrain();
  if (shown?.kind !== 'cloud') return undefined;
  const scope = shownBrainStorageScope(shown);
  const item = localItem(CANCELLED_IMPORTS_BASE, scope);
  const lock = storageName(CANCELLED_IMPORTS_LOCK_BASE, scope);
  return item === undefined || lock === undefined ? undefined : { item, lock };
}

function ownerLock(journal: Journal, id: string): string {
  return `${journal.lock}:${id}`;
}

function isStoredImport(value: unknown): value is StoredImport {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'path' in value &&
    typeof value.path === 'string'
  );
}

function storedImports(item: StoredItem): readonly StoredImport[] {
  const raw = item.read();
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(value) ? value.filter(isStoredImport) : [];
}

function update(
  journal: Journal,
  change: (imports: readonly StoredImport[]) => readonly StoredImport[],
): Promise<void> {
  return navigator.locks.request(journal.lock, () => {
    const imports = change(storedImports(journal.item));
    if (imports.length === 0) journal.item.remove();
    else journal.item.write(JSON.stringify(imports.slice(-CANCELLED_IMPORTS_KEPT)));
  });
}

export const browserCancelledImportJournal: CancelledImportJournal = {
  sent(id, path) {
    const journal = shownCloudBrainJournal();
    if (journal === undefined) return undefined;
    const owned = Promise.withResolvers<void>();
    let kept = false;
    return {
      keep() {
        if (kept) return;
        kept = true;
        void navigator.locks.request(ownerLock(journal, id), async () => {
          await update(journal, (imports) => [
            ...imports.filter((stored) => stored.id !== id),
            { id, path },
          ]);
          await owned.promise;
          await update(journal, (imports) => imports.filter((stored) => stored.id !== id));
        });
      },
      forget() {
        owned.resolve();
      },
    };
  },
};

export async function leftCancelledImports(): Promise<LeftCancelledImports | undefined> {
  const journal = shownCloudBrainJournal();
  if (journal === undefined) return undefined;
  const left = await navigator.locks.request(journal.lock, async () => {
    const { held = [] } = await navigator.locks.query();
    const owned = new Set(held.flatMap((lock) => (lock.name === undefined ? [] : [lock.name])));
    return storedImports(journal.item).filter(
      (stored) => !owned.has(ownerLock(journal, stored.id)),
    );
  });
  if (left.length === 0) return undefined;
  const ids = new Set(left.map((stored) => stored.id));
  return {
    journal: journal.lock,
    paths: left.map((stored) => stored.path),
    dismiss: () => update(journal, (imports) => imports.filter((stored) => !ids.has(stored.id))),
  };
}
