import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { type ScopedStorageScope, storageName } from '@inkeep/openknowledge-core/names';
import { isShellPage } from './brain-capabilities';
import { localItem, type StoredItem } from './browser-storage/web-storage';
import { createKeyStillRemembered } from './new-page-create';
import { subscribeAccountSession } from './page-account';
import {
  type FailedPendingBrain,
  holdsUnacknowledgedWriting,
  NO_PENDING_BRAINS,
  type PendingBrainEvent,
  type PendingBrainFailure,
  type PendingBrainIdentity,
  type PendingBrainPath,
  type PendingBrainRecord,
  type PendingBrainRoute,
  type PendingBrainServerAnswer,
  type PendingBrainWrite,
  pagesMadeDuringPendingSetup,
  pendingBrainHoldsCopy,
  pendingBrainRecordAt,
  pendingBrainRecordSchema,
  routePendingBrain,
  transitionPendingBrains,
  unacknowledgedWritingNames,
  type WritingCarryTarget,
} from './pending-brain-record-state';
import { accountStorageScope, pageAccountForStorage, subscribePageBrain } from './storage-scope';

export type {
  FailedPendingBrain,
  PendingBrainFailure,
  PendingBrainIdentity,
  PendingBrainPath,
  PendingBrainRecord,
  PendingBrainRoute,
  PendingBrainServerAnswer,
  WritingCarryTarget,
} from './pending-brain-record-state';

const PENDING_BRAINS = ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.pendingBrains;

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: parsed records keyed by account storage key, reused only while the stored text is unchanged.
const lastRead = new Map<
  string,
  { readonly raw: string | null; readonly records: readonly PendingBrainRecord[] }
>();

interface StoredRecords {
  readonly name: string;
  readonly item: StoredItem;
}

function storedRecords(scope: ScopedStorageScope): StoredRecords | undefined {
  const name = storageName(PENDING_BRAINS, scope);
  const item = localItem(PENDING_BRAINS, scope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function recordsOfAccount(accountId: string): StoredRecords | undefined {
  return isShellPage() ? storedRecords(accountStorageScope(accountId)) : undefined;
}

function recordsOfSignedInAccount(): StoredRecords | undefined {
  const page = pageAccountForStorage();
  return page?.signedIn === true
    ? storedRecords({ per: 'account', account: page.account })
    : undefined;
}

function storedEntries(raw: string | null): unknown[] {
  if (raw === null) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    if (Array.isArray(entries)) return entries;
    console.warn('[pending-brain] stored records are not a list');
  } catch (error) {
    console.warn('[pending-brain] stored records are not JSON', error);
  }
  return [];
}

function readRecords(stored: StoredRecords | undefined): readonly PendingBrainRecord[] {
  if (stored === undefined) return NO_PENDING_BRAINS;
  const raw = stored.item.read();
  const cached = lastRead.get(stored.name);
  if (cached?.raw === raw) return cached.records;
  const readable = storedEntries(raw).flatMap((entry) => {
    const parsed = pendingBrainRecordSchema.safeParse(entry);
    if (parsed.success) return [parsed.data];
    console.warn('[pending-brain] a stored record does not match its schema', parsed.error.issues);
    return [];
  });
  const records = readable.length > 0 ? readable : NO_PENDING_BRAINS;
  lastRead.set(stored.name, { raw, records });
  return records;
}

function writeRecords(stored: StoredRecords, records: readonly PendingBrainRecord[]): void {
  const saved =
    records.length === 0 ? stored.item.remove() : stored.item.write(JSON.stringify(records));
  if (!saved) console.warn('[pending-brain] records could not be saved');
  for (const listener of listeners) listener();
}

function apply(accountId: string, event: PendingBrainEvent): void {
  const stored = recordsOfAccount(accountId);
  if (stored === undefined) return;
  const records = readRecords(stored);
  const next = transitionPendingBrains(records, event);
  if (next !== records) writeRecords(stored, next);
}

export function readPendingBrains(accountId: string): readonly PendingBrainRecord[] {
  return readRecords(recordsOfAccount(accountId));
}

export function preparePendingBrainWrite(
  accountId: string,
  brainId: string,
  request: string,
  verifyOnly = false,
): (PendingBrainWrite & { status: 'new' | 'resuming' | 'verify' }) | undefined {
  const current = () =>
    readPendingBrains(accountId).find((candidate) => candidate.brainId === brainId)?.writes?.[
      request
    ];
  const previous = current();
  const resuming = previous && !previous.refused;
  if (
    previous &&
    (verifyOnly ||
      previous.verifyPath !== undefined ||
      previous.documentId !== undefined ||
      (resuming && !createKeyStillRemembered(previous.firstSentAt)))
  )
    return { ...previous, status: 'verify' };
  if (verifyOnly) return undefined;
  const idempotencyKey = previous?.idempotencyKey ?? crypto.randomUUID();
  apply(accountId, {
    kind: 'write-started',
    brainId,
    request,
    attempt: { idempotencyKey, firstSentAt: Date.now() },
  });
  const saved = current();
  if (!saved || saved.refused || saved.idempotencyKey !== idempotencyKey) return undefined;
  if (resuming && (saved.unconfirmedSends ?? 1) <= (previous.unconfirmedSends ?? 1))
    return undefined;
  return { ...saved, status: (saved.unconfirmedSends ?? 1) > 1 ? 'resuming' : 'new' };
}

export function rememberSetupPageReceipt(
  accountId: string,
  brainId: string,
  request: string,
  idempotencyKey: string,
  receipt: Extract<PendingBrainEvent, { kind: 'write-confirmed' }>['receipt'],
): void {
  apply(accountId, {
    kind: 'write-confirmed',
    brainId,
    request,
    idempotencyKey,
    receipt,
  });
}

export function recordUnappliedBrainWrite(
  accountId: string,
  brainId: string,
  request: string,
  idempotencyKey: string,
  retry: 'reuse-key' | 'new-key',
): void {
  apply(accountId, { kind: 'write-unapplied', brainId, request, idempotencyKey, retry });
}

function watchSignedInAccountRecords(listener: () => void): () => void {
  return recordsOfSignedInAccount()?.item.watch(listener) ?? (() => {});
}

export function subscribePendingBrains(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = watchSignedInAccountRecords(listener);
  const watchAgain = () => {
    stopWatching();
    stopWatching = watchSignedInAccountRecords(listener);
  };
  const stopAccount = subscribeAccountSession(watchAgain);
  const stopBrain = subscribePageBrain(watchAgain);
  return () => {
    listeners.delete(listener);
    stopAccount();
    stopBrain();
    stopWatching();
  };
}

export function recordAcceptedBrain(accountId: string, brain: PendingBrainIdentity): void {
  apply(accountId, { kind: 'accepted', brain });
}

export function notePendingWriting(accountId: string, brainId: string, at = Date.now()): void {
  apply(accountId, { kind: 'wrote', brainId, at });
}

export function markPendingBrainReady(accountId: string, brainId: string): void {
  apply(accountId, { kind: 'ready', brainId });
}

export function markPendingBrainFailed(
  accountId: string,
  brainId: string,
  failure: PendingBrainFailure,
): void {
  apply(accountId, { kind: 'failed', brainId, failure });
}

export function notePageMadeDuringSetup(
  accountId: string,
  brainId: string,
  documentPath: string,
): void {
  apply(accountId, { kind: 'page-made', brainId, documentPath });
}

export function notePageChangedDuringSetup(
  accountId: string,
  brainId: string,
  fromDocumentPath: string,
  toDocumentPath: string | null,
): void {
  apply(accountId, { kind: 'page-changed', brainId, fromDocumentPath, toDocumentPath });
}

export function pagesMadeDuringSetup(accountId: string, brainId: string): readonly string[] {
  return pagesMadeDuringPendingSetup(readPendingBrains(accountId), brainId);
}

export function markPendingBrainSynced(
  accountId: string,
  brainId: string,
  settledPages: readonly string[],
): void {
  apply(accountId, { kind: 'synced', brainId, settledPages });
}

export function noteWritingCarryFailed(
  accountId: string,
  fromBrainId: string,
  carriedTo: WritingCarryTarget,
): void {
  apply(accountId, { kind: 'carry-failed', brainId: fromBrainId, carriedTo });
}

export function noteCopyDelivered(
  accountId: string,
  fromBrainId: string,
  toBrainId: string,
  copyKey: string,
  renamedTo: string | undefined,
): void {
  apply(accountId, { kind: 'copy-delivered', brainId: fromBrainId, toBrainId, copyKey, renamedTo });
}

export function discardPendingBrain(accountId: string, brainId: string): void {
  apply(accountId, { kind: 'discarded', brainId });
}

export function takesPendingWriting(accountId: string, brainId: string): boolean {
  return readPendingBrains(accountId).some(
    (record) => record.brainId === brainId && record.phase === 'accepted',
  );
}

export function holdsPendingBrainCopy(accountId: string, brainId: string): boolean {
  return pendingBrainHoldsCopy(readPendingBrains(accountId), brainId);
}

export function pendingBrainAt(
  accountId: string,
  path: PendingBrainPath,
): PendingBrainRecord | undefined {
  return pendingBrainRecordAt(readPendingBrains(accountId), path);
}

export function pendingBrainRoute(
  accountId: string,
  path: PendingBrainPath,
  answer: PendingBrainServerAnswer,
  now = Date.now(),
): PendingBrainRoute {
  const { route, event } = routePendingBrain(readPendingBrains(accountId), path, answer, now);
  if (event !== null) apply(accountId, event);
  return route;
}

export function failedPendingBrains(accountId: string): readonly FailedPendingBrain[] {
  return readPendingBrains(accountId).filter(
    (record): record is FailedPendingBrain => record.phase === 'failed',
  );
}

export function signedInAccountHoldsUnacknowledgedWriting(): boolean {
  return holdsUnacknowledgedWriting(readRecords(recordsOfSignedInAccount()));
}

export function signedInAccountUnacknowledgedWritingNames(): readonly string[] {
  return unacknowledgedWritingNames(readRecords(recordsOfSignedInAccount()));
}

export function resetPendingBrainsForTests(): void {
  listeners.clear();
  lastRead.clear();
}
