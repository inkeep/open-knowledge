import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import * as Y from 'yjs';
import type { DocumentEditorKind } from '@/components/document-editor-kind';
import {
  canListStoredDatabases,
  indexedDbAvailable,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseExists,
  storedDatabaseName,
} from '@/lib/browser-storage/indexed-db';
import { createKeyStillRemembered } from '@/lib/new-page-create';
import {
  clientPersistenceDbName,
  documentContentHash,
  type PeekStoredLineageEpochArgs,
  SERVER_SNAPSHOT_HASH_KEY,
} from './client-persistence';

export class RecoveryPreservationError extends Error {
  constructor(cause: unknown) {
    super('Cannot preserve pending edits', { cause });
  }
}

export interface RecoveryScope {
  namespace: string | null;
  accountId?: string;
  storageScope?: ScopedStorageScope;
}

const RECOVERED_EDITS_BASE = 'recovered-edits-v2';

export type RecoveredEditReason =
  | 'document-changed'
  | 'document-deleted'
  | 'document-deleted-here'
  | 'document-converted'
  | 'merge-unavailable'
  | 'edit-refused'
  | 'page-not-created'
  | 'created-page-not-saved';

export type HeldPageResume = { readonly create: 'sending' | 'answered' } & (
  | { readonly idempotencyKey: string; readonly keyFirstSentAt: number }
  | { readonly idempotencyKey: null; readonly keyFirstSentAt: null }
);

export interface RecoveredEdit {
  id: string;
  documentPath: string;
  branch: string;
  markdown: string;
  savedAt: number;
  reason?: RecoveredEditReason;
  editorKind?: DocumentEditorKind;
  savedPath?: string;
  saveAttempt?: {
    readonly path: string;
    readonly idempotencyKey: string;
    readonly firstSentAt: number;
    readonly unconfirmedSends?: number;
  };
  heldBy?: string;
  heldState?: Uint8Array;
  resume?: HeldPageResume;
}

const STORED_PATH = 'docName';
const STORED_SAVED_PATH = 'savedDocName';

type StoredEdit = Omit<RecoveredEdit, 'documentPath' | 'savedPath'> & {
  [STORED_PATH]: string;
  [STORED_SAVED_PATH]?: string;
};

function readEdit({
  [STORED_PATH]: documentPath,
  [STORED_SAVED_PATH]: savedPath,
  ...edit
}: StoredEdit): RecoveredEdit {
  return { ...edit, documentPath, ...(savedPath === undefined ? {} : { savedPath }) };
}

function storedEdit({ documentPath, savedPath, ...edit }: RecoveredEdit): StoredEdit {
  return {
    ...edit,
    [STORED_PATH]: documentPath,
    ...(savedPath === undefined ? {} : { [STORED_SAVED_PATH]: savedPath }),
  };
}

export interface ResumableHeldPageCopy extends RecoveredEdit {
  heldBy: string;
  heldState: Uint8Array;
  resume: HeldPageResume;
}

function resumesHeldPage(edit: RecoveredEdit): edit is ResumableHeldPageCopy {
  return edit.heldBy !== undefined && edit.heldState !== undefined && edit.resume !== undefined;
}

export function resumableHeldPages(
  edits: readonly RecoveredEdit[],
): ReadonlyMap<string, readonly ResumableHeldPageCopy[]> {
  const holds = new Map<string, RecoveredEdit[]>();
  for (const edit of edits)
    if (edit.heldBy !== undefined)
      holds.set(edit.heldBy, [...(holds.get(edit.heldBy) ?? []), edit]);
  const resumable = new Map<string, readonly ResumableHeldPageCopy[]>();
  for (const [lock, held] of holds) {
    const copies = held.filter(resumesHeldPage);
    if (copies.length === held.length) resumable.set(lock, copies);
  }
  return resumable;
}

export function recoveredEditsDatabaseName(scope: RecoveryScope): StoredDatabaseName | undefined {
  return scope.storageScope === undefined
    ? undefined
    : storedDatabaseName(RECOVERED_EDITS_BASE, scope.storageScope);
}

function openRecoveryDb(scope: RecoveryScope): Promise<IDBDatabase> {
  const name = recoveredEditsDatabaseName(scope);
  if (name === undefined)
    return Promise.reject(new Error('Recovered edits are kept only for a brain or a file'));
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('edits', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readRecoveredEdits(scope: RecoveryScope): Promise<RecoveredEdit[]> {
  if (!indexedDbAvailable() || recoveredEditsDatabaseName(scope) === undefined) return [];
  const db = await openRecoveryDb(scope);
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('edits').objectStore('edits').getAll();
      request.onsuccess = () => resolve((request.result as StoredEdit[]).map(readEdit));
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function saveRecoveredEdit(
  scope: RecoveryScope,
  input: Pick<
    RecoveredEdit,
    'documentPath' | 'branch' | 'markdown' | 'reason' | 'heldBy' | 'heldState' | 'resume'
  > & {
    editorKind: DocumentEditorKind | undefined;
  },
): Promise<RecoveredEdit> {
  const db = await openRecoveryDb(scope);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('edits', 'readwrite');
      const store = tx.objectStore('edits');
      const request = store.getAll();
      let edit: RecoveredEdit;
      request.onsuccess = () => {
        const existing = (request.result as StoredEdit[]).find(
          (row) =>
            row[STORED_PATH] === input.documentPath &&
            row.branch === input.branch &&
            row.markdown === input.markdown &&
            row.heldBy === input.heldBy,
        );
        edit = existing ? readEdit(existing) : { ...input, id: randomUUID(), savedAt: Date.now() };
        if (
          input.heldBy !== undefined ||
          edit.reason === undefined ||
          edit.reason === 'merge-unavailable'
        )
          edit.reason = input.reason ?? 'merge-unavailable';
        if (edit.editorKind === undefined && input.editorKind !== undefined)
          edit.editorKind = input.editorKind;
        if (input.heldState !== undefined) {
          edit.heldState = input.heldState;
          edit.savedAt = Date.now();
        }
        if (input.resume === undefined) delete edit.resume;
        else edit.resume = input.resume;
        store.put(storedEdit(edit));
      };
      tx.oncomplete = () => resolve(edit);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Recovery write aborted'));
    });
  } finally {
    db.close();
  }
}

async function updateRecoveredEdit(
  scope: RecoveryScope,
  id: string,
  update: (edit: RecoveredEdit) => void,
): Promise<boolean> {
  const db = await openRecoveryDb(scope);
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction('edits', 'readwrite');
      const store = tx.objectStore('edits');
      let retained = false;
      const request = store.get(id);
      request.onsuccess = () => {
        const stored = request.result as StoredEdit | undefined;
        const edit = stored && readEdit(stored);
        if (edit && edit.savedPath === undefined) {
          update(edit);
          store.put(storedEdit(edit));
          retained = true;
        }
      };
      tx.oncomplete = () => resolve(retained);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Recovery receipt write aborted'));
    });
  } finally {
    db.close();
  }
}

type RecoveredSaveAttempt = NonNullable<RecoveredEdit['saveAttempt']> & {
  readonly status: 'new' | 'resuming' | 'expired';
};

export async function prepareRecoveredEditSave(
  scope: RecoveryScope,
  id: string,
  path: string,
): Promise<RecoveredSaveAttempt | undefined> {
  let attempt: RecoveredSaveAttempt | undefined;
  await updateRecoveredEdit(scope, id, (edit) => {
    const existing = edit.saveAttempt;
    if (existing === undefined) {
      edit.saveAttempt = { path, idempotencyKey: randomUUID(), firstSentAt: Date.now() };
      attempt = { ...edit.saveAttempt, status: 'new' };
      return;
    }
    if (!createKeyStillRemembered(existing.firstSentAt)) {
      attempt = { ...existing, status: 'expired' };
      return;
    }
    edit.saveAttempt = { ...existing, unconfirmedSends: (existing.unconfirmedSends ?? 1) + 1 };
    attempt = { ...edit.saveAttempt, status: 'resuming' };
  });
  return attempt;
}

export async function releaseUnappliedRecoveredEditSave(
  scope: RecoveryScope,
  id: string,
  idempotencyKey: string,
): Promise<boolean> {
  let released = false;
  await updateRecoveredEdit(scope, id, (edit) => {
    const attempt = edit.saveAttempt;
    if (attempt?.idempotencyKey !== idempotencyKey) return;
    const remaining = (attempt.unconfirmedSends ?? 1) - 1;
    if (remaining > 0) {
      edit.saveAttempt = { ...attempt, unconfirmedSends: remaining };
      return;
    }
    delete edit.saveAttempt;
    released = true;
  });
  return released;
}

export function recordRecoveredEditSaved(
  scope: RecoveryScope,
  id: string,
  documentPath: string,
): Promise<boolean> {
  return updateRecoveredEdit(scope, id, (edit) => {
    edit.savedPath = documentPath;
    delete edit.saveAttempt;
  });
}

export async function removeRecoveredEdit(scope: RecoveryScope, id: string): Promise<void> {
  const db = await openRecoveryDb(scope);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('edits', 'readwrite');
      tx.objectStore('edits').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Recovery removal aborted'));
    });
  } finally {
    db.close();
  }
}

export interface StoredDocument {
  document: Y.Doc;
  serverStateHash: string | null;
}

export async function isServerSnapshot(
  doc: Y.Doc,
  stored: StoredDocument | null,
): Promise<boolean> {
  return (
    globalThis.crypto?.subtle !== undefined &&
    stored?.serverStateHash !== null &&
    stored?.serverStateHash !== undefined &&
    (await documentContentHash(doc)) === stored.serverStateHash
  );
}

export async function readStoredDocument(
  args: PeekStoredLineageEpochArgs,
): Promise<StoredDocument | null> {
  const name = clientPersistenceDbName(args);
  if (name === undefined || !indexedDbAvailable()) return null;
  if (canListStoredDatabases() && !(await storedDatabaseExists(name))) return null;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = openStoredDatabase(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains('updates')) return null;
    const updates = await new Promise<Uint8Array[]>((resolve, reject) => {
      const request = db.transaction('updates').objectStore('updates').getAll();
      request.onsuccess = () => resolve(request.result as Uint8Array[]);
      request.onerror = () => reject(request.error);
    });
    if (updates.length === 0) return null;
    const serverStateHash = db.objectStoreNames.contains('custom')
      ? await new Promise<unknown>((resolve, reject) => {
          const request = db
            .transaction('custom')
            .objectStore('custom')
            .get(SERVER_SNAPSHOT_HASH_KEY);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        })
      : null;
    const doc = new Y.Doc();
    try {
      for (const update of updates) Y.applyUpdate(doc, update);
      return {
        document: doc,
        serverStateHash: typeof serverStateHash === 'string' ? serverStateHash : null,
      };
    } catch (error) {
      doc.destroy();
      throw error;
    }
  } finally {
    db.close();
  }
}
