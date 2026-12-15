import type { HocuspocusProvider, onCloseParameters } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type CloudConnection,
  cloudConnection,
  subscribeCloudConnection,
} from '@/lib/cloud-connection';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import {
  cancelCollaborationSubscription,
  collaborationSessionFor,
  isPhysicalCollaborationClose,
  isRefusedCollaborationRetryQueued,
  retryRefusedCollaborationNow,
  watchRefusedCollaborationRetry,
} from '@/lib/collaboration-session';
import { mark } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';
import { emitColdMountChild, finalizeColdMountSpan } from '@/lib/perf/otel-spans';
import { firstContent } from '@/lib/perf/startup-marks';
import {
  ClientOutdatedError,
  DocumentNotFoundError,
  SyncCapacityError,
  SyncNotTextError,
  SyncPageOpenError,
  SyncPageSizeError,
} from './document-refusals';
import { getMountId } from './mount-id-registry';

export function getSyncTimeoutMs(): number {
  return readNumericOverride('SYNC_TIMEOUT_MS', 30_000);
}

const LOCAL_COPY_WAIT_MS = 3_000;

export type SavedCopyAtFailure = 'none' | 'unusable';

export class SyncTimeoutError extends Error {
  readonly docName: string;
  readonly elapsedMs: number;
  readonly savedCopy: SavedCopyAtFailure;
  constructor(docName: string, elapsedMs: number, savedCopy: SavedCopyAtFailure) {
    super(`Sync timed out for "${docName}" after ${elapsedMs}ms`);
    this.name = 'SyncTimeoutError';
    this.docName = docName;
    this.elapsedMs = elapsedMs;
    this.savedCopy = savedCopy;
  }
}

export class PreSyncDisconnectError extends Error {
  readonly docName: string;
  readonly savedCopy: SavedCopyAtFailure;
  constructor(docName: string, savedCopy: SavedCopyAtFailure) {
    super(`Provider disconnected before sync for "${docName}"`);
    this.name = 'PreSyncDisconnectError';
    this.docName = docName;
    this.savedCopy = savedCopy;
  }
}

export class SyncAccessError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`Access refused for "${docName}"`);
    this.name = 'SyncAccessError';
    this.docName = docName;
  }
}

class SyncEditAccessError extends SyncAccessError {
  constructor(docName: string) {
    super(docName);
    this.name = 'SyncEditAccessError';
  }
}

export class SyncBrainOpenFailedError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`The brain did not finish opening, so "${docName}" cannot be opened`);
    this.name = 'SyncProjectOpenFailedError';
    this.docName = docName;
  }
}

export type CollaborationError =
  | SyncAccessError
  | SyncPageOpenError
  | SyncPageSizeError
  | SyncNotTextError;

export class BridgeSetupError extends Error {
  readonly docName: string;
  readonly cause?: unknown;
  constructor(docName: string, cause?: unknown) {
    const causeMsg = cause instanceof Error ? cause.message : String(cause ?? 'unknown');
    super(`Bridge setup failed for "${docName}": ${causeMsg}`);
    this.name = 'BridgeSetupError';
    this.docName = docName;
    this.cause = cause;
  }
}

export class ServerCapabilityMismatchError extends Error {
  readonly docName: string;
  readonly missingCapability: string;
  constructor(docName: string, missingCapability: string) {
    super(`Server is missing capability "${missingCapability}" required to open "${docName}".`);
    this.name = 'ServerCapabilityMismatchError';
    this.docName = docName;
    this.missingCapability = missingCapability;
  }
}

interface CacheEntry {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  createdAt: number;
  timeoutDeadline: number;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  transportRecovering: boolean;
  provider: HocuspocusProvider;
  onSynced: () => void;
  onClose: (data: onCloseParameters) => void;
  onAuthenticationFailed: (data: { reason: string }) => void;
  settled: boolean;
  resolved: boolean;
  detached: boolean;
  failWithoutServer?: () => void;
  stopWatchingConnection?: () => void;
  refusalWatchers?: Set<(opened: boolean) => void>;
}

interface RecordedClose {
  readonly code: number | null;
  readonly reason: string | null;
}

interface EarlyFailure {
  readonly error: Error;
  readonly close?: RecordedClose;
}

const cache = new Map<string, CacheEntry>();
// precedent #project-scope-as-one-unit app-wide: weak provider keys isolate retired waits by instance across brain switches.
const retiredSyncPromises = new WeakMap<HocuspocusProvider, Promise<void>>();
const earlyFailures = new WeakMap<HocuspocusProvider, EarlyFailure>();
const refusedEntries = new WeakMap<CacheEntry, Error>();
// precedent #project-scope-as-one-unit app-wide: keyed by the refusal error itself, which only the boundary that caught it holds, so a later project cannot read an outcome it never caught.
const clearedRefusals = new WeakMap<Error, HocuspocusProvider>();
// precedent #project-scope-as-one-unit app-wide: keyed by provider objects, which a project switch disposes, so no entry outlives the project it was made for.
const failedPages = new WeakSet<HocuspocusProvider>();
// precedent #project-scope-as-one-unit app-wide: keyed by provider objects, which a project switch disposes, so no entry outlives the project it was made for.
const pageFailureListeners = new WeakMap<HocuspocusProvider, Set<() => void>>();

function notePageFailed(provider: HocuspocusProvider): void {
  failedPages.add(provider);
  for (const listener of pageFailureListeners.get(provider) ?? []) listener();
}

export function awaitPageAnswer(provider: HocuspocusProvider, begin: () => () => void): () => void {
  let answered: (() => void) | null = null;
  const release = () => {
    answered?.();
    answered = null;
  };
  const update = () => {
    if (failedPages.has(provider) || provider.synced) release();
    else answered ??= begin();
  };
  const closed = () => {
    if (!failedPages.has(provider)) answered ??= begin();
  };
  const listeners = pageFailureListeners.get(provider) ?? new Set<() => void>();
  pageFailureListeners.set(provider, listeners);
  listeners.add(release);
  provider.on('synced', update);
  provider.on('status', update);
  provider.on('close', closed);
  provider.on('authenticated', update);
  update();
  return () => {
    listeners.delete(release);
    provider.off('synced', update);
    provider.off('status', update);
    provider.off('close', closed);
    provider.off('authenticated', update);
    release();
  };
}

function authenticationError(
  docName: string,
  reason: string,
  provider: HocuspocusProvider,
): Error | undefined {
  if (
    reason === COLLABORATION_REJECTION.temporarilyUnavailable ||
    reason.startsWith('server-instance-mismatch') ||
    (reason === 'brain-mismatch' && collaborationSessionFor(provider).hasLossListener) ||
    reason.startsWith('doc-lineage-mismatch') ||
    reason.startsWith('rename-redirect')
  )
    return undefined;
  if (reason === COLLABORATION_REJECTION.documentOpenFailed) return new SyncPageOpenError(docName);
  if (reason === COLLABORATION_REJECTION.documentOpenTooLarge)
    return new SyncPageSizeError(docName);
  if (reason === COLLABORATION_REJECTION.residentLimit) return new SyncCapacityError(docName);
  if (reason === COLLABORATION_REJECTION.documentNotText) return new SyncNotTextError(docName);
  if (reason.startsWith(COLLABORATION_REJECTION.editAccessRequired))
    return new SyncEditAccessError(docName);
  if (reason === COLLABORATION_REJECTION.projectOpenFailed)
    return new SyncBrainOpenFailedError(docName);
  return reason.startsWith('doc-deleted')
    ? new DocumentNotFoundError(docName)
    : reason.startsWith('client-outdated')
      ? new ClientOutdatedError(docName)
      : new SyncAccessError(docName);
}

function closeFailure(docName: string, event: onCloseParameters['event']): Required<EarlyFailure> {
  return {
    error: [1008, 4401, 4403].includes(event?.code)
      ? new SyncAccessError(docName)
      : new PreSyncDisconnectError(docName, 'none'),
    close: { code: event?.code ?? null, reason: event?.reason ?? null },
  };
}

function reportHeldClose(docName: string, close: RecordedClose): void {
  console.warn(
    `[syncPromise] ${docName} closed before sync (close ${close.code ?? '<none>'} "${close.reason ?? ''}"); waiting while the connection is ${cloudConnection()}`,
  );
  mark('ok/sync/close-held', {
    docName,
    mountId: getMountId(docName),
    closeCode: close.code,
    closeReason: close.reason,
    connection: cloudConnection(),
  });
}

function reportCloseRejection(docName: string, error: Error, close: RecordedClose): void {
  console.warn(
    `[syncPromise] ${docName} rejected: ${error.message} (close ${close.code ?? '<none>'} "${close.reason ?? ''}")`,
  );
  mark('ok/sync/reject', {
    docName,
    mountId: getMountId(docName),
    reason: 'pre-sync-disconnect',
    closeCode: close.code,
    closeReason: close.reason,
  });
}

export function trackSyncFailure(docName: string, provider: HocuspocusProvider): void {
  let redirected = false;
  const failed = ({ reason }: { reason: string }) => {
    const error = authenticationError(docName, reason, provider);
    if (error) {
      earlyFailures.set(provider, { error });
      notePageFailed(provider);
      const previous = cache.get(docName);
      if (
        error instanceof SyncPageSizeError &&
        previous?.provider === provider &&
        previous.resolved
      ) {
        detach(previous);
        const refused = makeRejectedSentinelEntry(createRejectedThenable<void>(error), provider);
        refusedEntries.set(refused, error);
        cache.set(docName, refused);
      } else if (
        !(error instanceof SyncCapacityError) &&
        previous?.provider === provider &&
        refusedEntries.get(previous) instanceof SyncCapacityError
      )
        invalidateSyncPromise(docName);
    } else if (reason !== COLLABORATION_REJECTION.temporarilyUnavailable) redirected = true;
  };
  const closed = ({ event }: onCloseParameters) => {
    if (redirected || earlyFailures.has(provider) || isPhysicalCollaborationClose(provider, event))
      return;
    const failure = closeFailure(docName, event);
    earlyFailures.set(provider, failure);
    if (failure.error instanceof SyncAccessError) notePageFailed(provider);
  };
  const accepted = (pageOpened: boolean) => {
    redirected = false;
    earlyFailures.delete(provider);
    failedPages.delete(provider);
    const entry = cache.get(docName);
    if (entry?.provider !== provider) return;
    const refusal = refusedEntries.get(entry);
    if (refusal === undefined || (!pageOpened && refusal instanceof SyncCapacityError)) return;
    invalidateSyncPromise(docName);
  };
  const authenticated = () => accepted(false);
  const synced = ({ state }: { state: boolean }) => {
    if (state) accepted(true);
  };
  const destroyed = () => {
    earlyFailures.delete(provider);
    provider.off('authenticationFailed', failed);
    provider.off('close', closed);
    provider.off('authenticated', authenticated);
    provider.off('synced', synced);
    provider.off('destroy', destroyed);
  };
  provider.on('authenticationFailed', failed);
  provider.on('close', closed);
  provider.on('authenticated', authenticated);
  provider.on('synced', synced);
  provider.on('destroy', destroyed);
}

interface LocalCopy {
  readonly provider: HocuspocusProvider;
  readonly ready: Promise<boolean>;
  available: boolean;
}

const localCopies = new Map<string, LocalCopy>();

function savedCopyAtFailure(docName: string, provider: HocuspocusProvider): SavedCopyAtFailure {
  return localCopies.get(docName)?.provider === provider ? 'unusable' : 'none';
}

interface ConnectionState {
  readonly elapsedMs: number;
  readonly socketStatus: string;
  readonly connection: CloudConnection;
  readonly silentMs: number | null;
}

function connectionState(provider: HocuspocusProvider, elapsedMs: number): ConnectionState {
  const socket = provider.configuration.websocketProvider;
  const lastMessageAt = socket.lastMessageReceived;
  return {
    elapsedMs,
    socketStatus: String(socket.status),
    connection: cloudConnection(),
    silentMs: lastMessageAt > 0 ? Math.max(0, Date.now() - lastMessageAt) : null,
  };
}

function describeConnection(state: ConnectionState): string {
  return `socket ${state.socketStatus}, connection ${state.connection}, last server message ${state.silentMs === null ? 'never' : `${state.silentMs}ms ago`}`;
}

function reportUnreachableRejection(
  docName: string,
  error: Error,
  provider: HocuspocusProvider,
  elapsedMs: number,
): void {
  const connection = connectionState(provider, elapsedMs);
  console.warn(
    `[syncPromise] ${docName} rejected: ${error.message} (server unreachable after ${elapsedMs}ms: ${describeConnection(connection)})`,
  );
  mark('ok/sync/reject', {
    docName,
    mountId: getMountId(docName),
    reason: 'server-unreachable',
    ...connection,
  });
}

function failIfOffline(entry: CacheEntry): void {
  if (cloudConnection() === 'offline') entry.failWithoutServer?.();
}

function openFromLocalCopy(docName: string): void {
  const entry = cache.get(docName);
  if (!entry || entry.settled || !isCloudBrain()) return;
  const copy = localCopies.get(docName);
  if (copy?.provider !== entry.provider) {
    failIfOffline(entry);
    return;
  }
  void copy.ready.then(
    (available) => {
      if (cache.get(docName) !== entry || entry.settled) return;
      if (available) resolveFromLocalCopy(docName);
      else failIfOffline(entry);
    },
    () => {},
  );
}

export function registerLocalCopy(
  docName: string,
  provider: HocuspocusProvider,
  ready: Promise<boolean>,
): void {
  if (!isCloudBrain()) return;
  const record: LocalCopy = { provider, ready, available: false };
  localCopies.set(docName, record);
  void ready.then(
    (available) => {
      if (localCopies.get(docName) !== record) return;
      record.available = available;
      openFromLocalCopy(docName);
    },
    () => {},
  );
}

export function forgetLocalCopy(docName: string, provider: HocuspocusProvider): void {
  if (localCopies.get(docName)?.provider === provider) localCopies.delete(docName);
}

function resolveFromLocalCopy(docName: string): boolean {
  const entry = cache.get(docName);
  if (!entry || entry.settled) return false;
  const copy = localCopies.get(docName);
  if (!copy || copy.provider !== entry.provider || !copy.available) return false;
  entry.settled = true;
  entry.resolved = true;
  const elapsed = Date.now() - entry.createdAt;
  console.log(`[syncPromise] ${docName} resolved from the local copy in ${elapsed}ms`);
  const mountId = getMountId(docName);
  mark('ok/sync/resolve', { docName, mountId, elapsedMs: elapsed, warm: false, local: true });
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.resolve();
  firstContent();
  if (mountId !== undefined) finalizeColdMountSpan(mountId);
  return true;
}

function settleWithLocalCopyOr(
  docName: string,
  provider: HocuspocusProvider,
  fail: () => void,
): void {
  const copy = localCopies.get(docName);
  if (!copy || copy.provider !== provider) {
    fail();
    return;
  }
  if (copy.available) {
    if (!resolveFromLocalCopy(docName)) fail();
    return;
  }
  let finished = false;
  const finish = (available: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(waitHandle);
    if (available && resolveFromLocalCopy(docName)) return;
    fail();
  };
  const waitHandle = setTimeout(() => finish(false), LOCAL_COPY_WAIT_MS);
  copy.ready.then(finish, () => finish(false));
}

let visibilityHandlerInstalled = false;

function hasPendingEntries(): boolean {
  for (const entry of cache.values()) {
    if (!entry.settled) return true;
  }
  return false;
}

function checkTimeoutsOnVisible(): void {
  if (typeof document === 'undefined') return;
  if (document.visibilityState !== 'visible') return;
  __reapTimedOutEntries(Date.now());
}

export function __reapTimedOutEntries(now: number): number {
  const reaped: Array<{ docName: string; elapsedMs: number }> = [];
  for (const [docName, entry] of cache) {
    if (entry.settled || now < entry.timeoutDeadline) continue;
    const elapsed = now - entry.createdAt;
    entry.settled = true;
    const error = new SyncTimeoutError(
      docName,
      elapsed,
      savedCopyAtFailure(docName, entry.provider),
    );
    cancelCollaborationSubscription(entry.provider);
    detach(entry);
    entry.reject(error);
    const reapMountId = getMountId(docName);
    if (reapMountId !== undefined) finalizeColdMountSpan(reapMountId);
    reaped.push({ docName, elapsedMs: elapsed });
  }
  if (reaped.length > 0) {
    const summary = reaped.map((r) => `${r.docName} (${r.elapsedMs}ms)`).join(', ');
    console.warn(
      `[syncPromise] reaped ${reaped.length} timed-out ${
        reaped.length === 1 ? 'entry' : 'entries'
      } on visibility restore (tab-sleep recovered): ${summary}`,
    );
  }
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  return reaped.length;
}

function installVisibilityHandler(): void {
  if (visibilityHandlerInstalled) return;
  if (typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', checkTimeoutsOnVisible);
  visibilityHandlerInstalled = true;
}

function uninstallVisibilityHandler(): void {
  if (!visibilityHandlerInstalled) return;
  if (typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', checkTimeoutsOnVisible);
  visibilityHandlerInstalled = false;
}

const armedRejections = new Map<string, 'timeout' | 'predisconnect'>();

// precedent #project-scope-as-one-unit app-wide: keyed by provider objects, which a project switch disposes, so no entry outlives the project it was made for.
const providersAwaitingCreate = new WeakSet<HocuspocusProvider>();

export function markAwaitingCreate(provider: HocuspocusProvider): void {
  providersAwaitingCreate.add(provider);
}

export function unmarkAwaitingCreate(provider: HocuspocusProvider): void {
  providersAwaitingCreate.delete(provider);
}

function detach(entry: CacheEntry): void {
  if (entry.detached) return;
  entry.detached = true;
  if (entry.timeoutHandle !== null) clearTimeout(entry.timeoutHandle);
  entry.timeoutHandle = null;
  entry.stopWatchingConnection?.();
  entry.provider.off('synced', entry.onSynced);
  entry.provider.off('close', entry.onClose);
  entry.provider.off('authenticationFailed', entry.onAuthenticationFailed);
}

export function syncPromise(docName: string, provider: HocuspocusProvider): Promise<void> {
  if (retiredSyncPromises.has(provider)) {
    return Promise.reject(new PreSyncDisconnectError(docName, 'none'));
  }
  return activeSyncPromise(docName, provider);
}

export function syncPromiseForSuspense(
  docName: string,
  provider: HocuspocusProvider,
): Promise<void> {
  return retiredSyncPromises.get(provider) ?? activeSyncPromise(docName, provider);
}

/**
 * Returning a pre-resolved promise here is what makes the "cold mount, warm content" path
 * (precedent #activity-suspense-use-promise(bounded-activity-mounts)) work — without this gate, every Activity-evicted-but-pool-resident revisit
 * would hang for 30s waiting on a listener that can never fire.
 */
function activeSyncPromise(docName: string, provider: HocuspocusProvider): Promise<void> {
  const existing = cache.get(docName);
  if (existing?.provider === provider) return existing.promise;
  if (existing) invalidateSyncPromise(docName);

  if (providersAwaitingCreate.has(provider)) {
    mark('ok/sync/create', { docName, mountId: getMountId(docName), warm: true });
    const promise = Promise.resolve();
    cache.set(docName, makeSentinelEntry(promise, provider));
    firstContent();
    return promise;
  }

  if (provider.synced) earlyFailures.delete(provider);
  const earlyFailure = earlyFailures.get(provider);
  if (earlyFailure && !(earlyFailure.error instanceof PreSyncDisconnectError)) {
    const earlyMountId = getMountId(docName);
    mark('ok/sync/create', { docName, mountId: earlyMountId, warm: false });
    if (earlyFailure.close) reportCloseRejection(docName, earlyFailure.error, earlyFailure.close);
    else console.warn(`[syncPromise] ${docName} rejected: ${earlyFailure.error.message}`);
    const promise = createRejectedThenable<void>(earlyFailure.error);
    const refused = makeRejectedSentinelEntry(promise, provider);
    refusedEntries.set(refused, earlyFailure.error);
    cache.set(docName, refused);
    if (earlyMountId !== undefined) finalizeColdMountSpan(earlyMountId);
    return promise;
  }

  const armed = armedRejections.get(docName);
  if (armed !== undefined) {
    armedRejections.delete(docName);
    const error =
      armed === 'timeout'
        ? new SyncTimeoutError(docName, 0, 'none')
        : new PreSyncDisconnectError(docName, 'none');
    console.warn(
      `[syncPromise] ${docName} rejected on creation (test hook, armed ${armed}): ${error.message}`,
    );
    mark('ok/sync/create', { docName, mountId: getMountId(docName), warm: false, armed });
    mark('ok/sync/reject', { docName, mountId: getMountId(docName), reason: `armed-${armed}` });
    const promise = createRejectedThenable<void>(error);
    cache.set(docName, makeRejectedSentinelEntry(promise, provider));
    return promise;
  }

  if (provider.synced) {
    console.log(`[syncPromise] ${docName} resolved synchronously (warm provider)`);
    const warmMountId = getMountId(docName);
    mark('ok/sync/create', { docName, mountId: warmMountId, warm: true });
    mark('ok/sync/resolve', { docName, mountId: warmMountId, elapsedMs: 0, warm: true });
    mark.histogram(
      'ok/sync/resolve-elapsed-ms',
      warmMountId !== undefined
        ? { docName, mountId: warmMountId, warm: true }
        : { docName, warm: true },
      0,
    );
    const promise = Promise.resolve();
    cache.set(docName, makeSentinelEntry(promise, provider));
    firstContent();
    return promise;
  }

  const createdAt = Date.now();
  console.log(`[syncPromise] ${docName} waiting for sync`);
  const { promise, resolve: resolveFn, reject: rejectFn } = Promise.withResolvers<void>();

  const onSynced = () => {
    const entry = cache.get(docName);
    if (!entry || entry.settled) return;
    entry.transportRecovering = false;
    entry.settled = true;
    entry.resolved = true;
    const elapsed = Date.now() - entry.createdAt;
    console.log(`[syncPromise] ${docName} resolved in ${elapsed}ms`);
    const coldMountId = getMountId(docName);
    mark('ok/sync/resolve', {
      docName,
      mountId: coldMountId,
      elapsedMs: elapsed,
      warm: false,
    });
    mark.histogram(
      'ok/sync/resolve-elapsed-ms',
      coldMountId !== undefined ? { docName, mountId: coldMountId } : { docName },
      elapsed,
    );
    detach(entry);
    if (!hasPendingEntries()) uninstallVisibilityHandler();
    entry.resolve();
    firstContent();
    if (coldMountId !== undefined) {
      const nowMs = Date.now();
      emitColdMountChild(
        coldMountId,
        'ok.sync-promise',
        { 'doc.name': docName, elapsed_ms: elapsed },
        entry.createdAt,
        nowMs,
      );
      finalizeColdMountSpan(coldMountId, nowMs);
    }
  };

  const rejectBeforeSync = (pending: CacheEntry, error: Error, close: RecordedClose | null) => {
    const entry = cache.get(docName);
    if (!entry || entry.settled || entry !== pending) return;
    entry.settled = true;
    if (close === null)
      reportUnreachableRejection(docName, error, provider, Date.now() - entry.createdAt);
    else reportCloseRejection(docName, error, close);
    const closeMountId = getMountId(docName);
    detach(entry);
    if (!hasPendingEntries()) uninstallVisibilityHandler();
    entry.reject(error);
    if (closeMountId !== undefined) finalizeColdMountSpan(closeMountId);
  };

  let recoveryRedirectReceived = false;
  const onClose = ({ event }: onCloseParameters) => {
    if (recoveryRedirectReceived) return;
    if (isPhysicalCollaborationClose(provider, event)) {
      const pending = cache.get(docName);
      if (pending && !pending.settled) {
        if (!pending.transportRecovering) {
          pending.transportRecovering = true;
          const timeoutMs = getSyncTimeoutMs();
          pending.timeoutDeadline = Date.now() + timeoutMs;
          armTimeout(pending, timeoutMs);
        }
      }
      return;
    }
    const pending = cache.get(docName);
    if (!pending || pending.settled) return;
    const accessRefused = [1008, 4401, 4403].includes(event?.code);
    const close = { code: event?.code ?? null, reason: event?.reason ?? null };
    if (accessRefused) {
      rejectBeforeSync(pending, new SyncAccessError(docName), close);
      return;
    }
    settleWithLocalCopyOr(docName, provider, () => {
      if (!isCloudBrain()) {
        rejectBeforeSync(pending, new PreSyncDisconnectError(docName, 'none'), close);
        return;
      }
      reportHeldClose(docName, close);
      failIfOffline(pending);
    });
  };

  const onAuthenticationFailed = ({ reason }: { reason: string }) => {
    if (
      cache.get(docName)?.provider !== provider ||
      reason === COLLABORATION_REJECTION.temporarilyUnavailable
    )
      return;
    const error = authenticationError(docName, reason, provider);
    if (!error) {
      recoveryRedirectReceived = true;
      return;
    }
    const refused = cache.get(docName);
    if (rejectSyncPromise(docName, error) && refused) refusedEntries.set(refused, error);
  };

  const armTimeout = (entry: CacheEntry, delayMs: number) => {
    if (entry.timeoutHandle !== null) clearTimeout(entry.timeoutHandle);
    let timeoutHandle: ReturnType<typeof setTimeout>;
    timeoutHandle = setTimeout(() => {
      const pending = cache.get(docName);
      if (!pending || pending.settled || pending !== entry) return;
      settleWithLocalCopyOr(docName, provider, () => {
        const current = cache.get(docName);
        if (
          !current ||
          current.settled ||
          current !== entry ||
          current.timeoutHandle !== timeoutHandle
        )
          return;
        current.settled = true;
        const elapsed = Date.now() - current.createdAt;
        const error = new SyncTimeoutError(docName, elapsed, savedCopyAtFailure(docName, provider));
        const connection = isCloudBrain() ? connectionState(current.provider, elapsed) : null;
        console.warn(
          connection === null
            ? `[syncPromise] ${docName} rejected: ${error.message}`
            : `[syncPromise] ${docName} rejected: ${error.message} (${describeConnection(connection)})`,
        );
        const timeoutMountId = getMountId(docName);
        mark('ok/sync/reject', {
          docName,
          mountId: timeoutMountId,
          reason: 'timeout',
          ...(connection ?? { elapsedMs: elapsed }),
        });
        cancelCollaborationSubscription(current.provider);
        detach(current);
        if (!hasPendingEntries()) uninstallVisibilityHandler();
        current.reject(error);
        if (timeoutMountId !== undefined) finalizeColdMountSpan(timeoutMountId);
      });
    }, delayMs);
    entry.timeoutHandle = timeoutHandle;
  };

  const timeoutMs = getSyncTimeoutMs();
  const timeoutDeadline = Date.now() + timeoutMs;
  const entry: CacheEntry = {
    promise,
    resolve: resolveFn,
    reject: (error) => {
      rejectFn(error);
      notePageFailed(provider);
    },
    createdAt,
    timeoutDeadline,
    timeoutHandle: null,
    transportRecovering: false,
    provider,
    onSynced,
    onClose,
    onAuthenticationFailed,
    settled: false,
    resolved: false,
    detached: false,
  };
  armTimeout(entry, timeoutMs);

  entry.failWithoutServer = () =>
    rejectBeforeSync(
      entry,
      new PreSyncDisconnectError(docName, savedCopyAtFailure(docName, provider)),
      null,
    );

  if (isCloudBrain())
    entry.stopWatchingConnection = subscribeCloudConnection(() => openFromLocalCopy(docName));

  cache.set(docName, entry);
  provider.on('synced', onSynced);
  provider.on('close', onClose);
  provider.on('authenticationFailed', onAuthenticationFailed);

  installVisibilityHandler();

  mark('ok/sync/create', { docName, mountId: getMountId(docName), warm: false });

  if (earlyFailure) {
    settleWithLocalCopyOr(docName, provider, () => {
      if (isCloudBrain()) {
        reportHeldClose(docName, earlyFailure.close ?? { code: null, reason: null });
        failIfOffline(entry);
        return;
      }
      if (!entry.settled) refusedEntries.set(entry, earlyFailure.error);
      rejectBeforeSync(
        entry,
        earlyFailure.error,
        earlyFailure.close ?? { code: null, reason: null },
      );
    });
  }

  queueMicrotask(() => openFromLocalCopy(docName));

  return promise;
}

function makeSentinelEntry(promise: Promise<void>, provider: HocuspocusProvider): CacheEntry {
  return {
    promise,
    resolve: () => {},
    reject: () => {},
    createdAt: Date.now(),
    timeoutDeadline: Date.now(),
    timeoutHandle: null,
    transportRecovering: false,
    provider,
    onSynced: () => {},
    onClose: () => {},
    onAuthenticationFailed: () => {},
    settled: true,
    resolved: true,
    detached: true,
  };
}

function createRejectedThenable<T>(error: Error): Promise<T> {
  const settled = Promise.reject(error) as Promise<T>;
  settled.catch(() => {});
  const thenable = settled as unknown as Promise<T> & {
    status: 'rejected';
    reason: Error;
  };
  thenable.status = 'rejected';
  thenable.reason = error;
  return thenable;
}

function makeRejectedSentinelEntry(
  promise: Promise<void>,
  provider: HocuspocusProvider,
): CacheEntry {
  return {
    promise,
    resolve: () => {},
    reject: () => {},
    createdAt: Date.now(),
    timeoutDeadline: Date.now(),
    timeoutHandle: null,
    transportRecovering: false,
    provider,
    onSynced: () => {},
    onClose: () => {},
    onAuthenticationFailed: () => {},
    settled: true,
    resolved: false,
    detached: true,
  };
}

export function syncPromiseHasResolved(docName: string): boolean {
  return cache.get(docName)?.resolved === true;
}

export function invalidateSyncPromise(docName: string): void {
  const entry = cache.get(docName);
  if (!entry) return;
  entry.settled = true;
  detach(entry);
  cache.delete(docName);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  const opened = entry.provider.synced;
  const refusal = refusedEntries.get(entry);
  if (refusal !== undefined) clearedRefusals.set(refusal, entry.provider);
  const watchers = entry.refusalWatchers;
  entry.refusalWatchers = undefined;
  for (const cleared of watchers ?? []) cleared(opened);
}

export function retireSyncPromise(docName: string, provider: HocuspocusProvider): void {
  retiredSyncPromises.set(provider, Promise.withResolvers<void>().promise);
  if (cache.get(docName)?.provider === provider) invalidateSyncPromise(docName);
}

type DocumentRefusal = Error & { readonly docName: string };

function refusedEntryFor(refusal: DocumentRefusal): CacheEntry | undefined {
  const entry = cache.get(refusal.docName);
  return entry !== undefined && refusedEntries.get(entry) === refusal ? entry : undefined;
}

export function retryRefusedOpenNow(refusal: DocumentRefusal): boolean {
  const entry = refusedEntryFor(refusal);
  return entry !== undefined && retryRefusedCollaborationNow(entry.provider);
}

export function isRefusedOpenAttempting(refusal: DocumentRefusal): boolean {
  const provider = refusedEntryFor(refusal)?.provider;
  return provider !== undefined && isRefusedCollaborationRetryQueued(provider) === false;
}

export function watchRefusedOpenAttempts(
  refusal: DocumentRefusal,
  onAttempting: (attempting: boolean) => void,
): () => void {
  const provider = refusedEntryFor(refusal)?.provider;
  if (provider === undefined) return () => {};
  return watchRefusedCollaborationRetry(provider, (queued) => onAttempting(!queued));
}

export function whenRefusalClears(
  refusal: DocumentRefusal,
  onCleared: (opened: boolean) => void,
): () => void {
  const entry = refusedEntryFor(refusal);
  if (entry === undefined) {
    onCleared(clearedRefusals.get(refusal)?.synced === true);
    return () => {};
  }
  const watchers = entry.refusalWatchers ?? new Set<(opened: boolean) => void>();
  entry.refusalWatchers = watchers;
  watchers.add(onCleared);
  return () => {
    watchers.delete(onCleared);
  };
}

export function rejectSyncPromise(docName: string, error: Error): boolean {
  const entry = cache.get(docName);
  if (!entry || entry.settled) return false;
  entry.settled = true;
  console.warn(`[syncPromise] ${docName} rejected: ${error.message}`);
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.reject(error);
  const rejectMountId = getMountId(docName);
  if (rejectMountId !== undefined) finalizeColdMountSpan(rejectMountId);
  return true;
}

export function __resetSyncPromiseCache(): void {
  for (const entry of cache.values()) {
    entry.settled = true;
    detach(entry);
  }
  cache.clear();
  localCopies.clear();
  armedRejections.clear();
  uninstallVisibilityHandler();
}

export function __syncPromiseSettled(docName: string): boolean {
  return cache.get(docName)?.settled ?? false;
}

export function __syncPromiseCacheSize(): number {
  return cache.size;
}

export function __rejectSyncPromise(
  docName: string,
  kind: 'timeout' | 'disconnect' = 'timeout',
): boolean {
  const entry = cache.get(docName);
  if (!entry || entry.settled) return false;
  entry.settled = true;
  const elapsed = Date.now() - entry.createdAt;
  const error =
    kind === 'timeout'
      ? new SyncTimeoutError(docName, elapsed, savedCopyAtFailure(docName, entry.provider))
      : new PreSyncDisconnectError(docName, savedCopyAtFailure(docName, entry.provider));
  console.warn(`[syncPromise] ${docName} force-rejected (test hook): ${error.message}`);
  cancelCollaborationSubscription(entry.provider);
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.reject(error);
  return true;
}

export function __test_armPendingRejection(
  docName: string,
  kind: 'timeout' | 'predisconnect' = 'timeout',
): void {
  armedRejections.set(docName, kind);
  console.warn(`[syncPromise] ${docName} armed for rejection on next creation (kind=${kind})`);
}

export function __test_clearArmedRejection(docName: string): boolean {
  return armedRejections.delete(docName);
}
