import {
  FOLDER_SYNC_IDENTITY_HEADER,
  folderSyncIdentityHeaders,
} from '@inkeep/openknowledge-core/public-api';

export interface FolderSyncBindingIdentity {
  readonly bindingId: string;
  readonly incarnationId: string;
}

export function identityHeaderValue(identity: FolderSyncBindingIdentity): string {
  return folderSyncIdentityHeaders(identity)[FOLDER_SYNC_IDENTITY_HEADER.binding] ?? '';
}

function sameIdentity(
  a: FolderSyncBindingIdentity | null,
  b: FolderSyncBindingIdentity | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.bindingId === b.bindingId && a.incarnationId === b.incarnationId;
}

export class FolderSyncIdentitySlot {
  #current: FolderSyncBindingIdentity | null = null;
  readonly #listeners = new Set<(identity: FolderSyncBindingIdentity | null) => void>();

  get current(): FolderSyncBindingIdentity | null {
    return this.#current;
  }

  set(identity: FolderSyncBindingIdentity | null): void {
    if (sameIdentity(this.#current, identity)) return;
    this.#current = identity === null ? null : Object.freeze({ ...identity });
    for (const listener of this.#listeners) listener(this.#current);
  }

  headers(): Readonly<Record<string, string>> {
    return this.#current === null ? {} : folderSyncIdentityHeaders(this.#current);
  }

  onChange(listener: (identity: FolderSyncBindingIdentity | null) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
