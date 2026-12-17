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
  readonly documentPath: string;
  readonly elapsedMs: number;
  readonly savedCopy: SavedCopyAtFailure;
  constructor(documentPath: string, elapsedMs: number, savedCopy: SavedCopyAtFailure) {
    super(`Sync timed out for "${documentPath}" after ${elapsedMs}ms`);
    this.name = 'SyncTimeoutError';
    this.documentPath = documentPath;
    this.elapsedMs = elapsedMs;
    this.savedCopy = savedCopy;
  }
}

export class PreSyncDisconnectError extends Error {
  readonly documentPath: string;
  readonly savedCopy: SavedCopyAtFailure;
  constructor(documentPath: string, savedCopy: SavedCopyAtFailure) {
    super(`Provider disconnected before sync for "${documentPath}"`);
    this.name = 'PreSyncDisconnectError';
    this.documentPath = documentPath;
    this.savedCopy = savedCopy;
  }
}

export class SyncAccessError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Access refused for "${documentPath}"`);
    this.name = 'SyncAccessError';
    this.documentPath = documentPath;
  }
}

class SyncEditAccessError extends SyncAccessError {
  constructor(documentPath: string) {
    super(documentPath);
    this.name = 'SyncEditAccessError';
  }
}

export class SyncBrainOpenFailedError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`The brain did not finish opening, so "${documentPath}" cannot be opened`);
    this.name = 'SyncProjectOpenFailedError';
    this.documentPath = documentPath;
  }
}

export type CollaborationError =
  | SyncAccessError
  | SyncPageOpenError
  | SyncPageSizeError
  | SyncNotTextError;

export class BridgeSetupError extends Error {
  readonly documentPath: string;
  readonly cause?: unknown;
  constructor(documentPath: string, cause?: unknown) {
    const causeMsg = cause instanceof Error ? cause.message : String(cause ?? 'unknown');
    super(`Bridge setup failed for "${documentPath}": ${causeMsg}`);
    this.name = 'BridgeSetupError';
    this.documentPath = documentPath;
    this.cause = cause;
  }
}

export class ServerCapabilityMismatchError extends Error {
  readonly documentPath: string;
  readonly missingCapability: string;
  constructor(documentPath: string, missingCapability: string) {
    super(
      `Server is missing capability "${missingCapability}" required to open "${documentPath}".`,
    );
    this.name = 'ServerCapabilityMismatchError';
    this.documentPath = documentPath;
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
  documentPath: string,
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
  if (reason === COLLABORATION_REJECTION.documentOpenFailed)
    return new SyncPageOpenError(documentPath);
  if (reason === COLLABORATION_REJECTION.documentOpenTooLarge)
    return new SyncPageSizeError(documentPath);
  if (reason === COLLABORATION_REJECTION.residentLimit) return new SyncCapacityError(documentPath);
  if (reason === COLLABORATION_REJECTION.documentNotText) return new SyncNotTextError(documentPath);
  if (reason.startsWith(COLLABORATION_REJECTION.editAccessRequired))
    return new SyncEditAccessError(documentPath);
  if (reason === COLLABORATION_REJECTION.projectOpenFailed)
    return new SyncBrainOpenFailedError(documentPath);
  return reason.startsWith('doc-deleted')
    ? new DocumentNotFoundError(documentPath)
    : reason.startsWith('client-outdated')
      ? new ClientOutdatedError(documentPath)
      : new SyncAccessError(documentPath);
}

function closeFailure(
  documentPath: string,
  event: onCloseParameters['event'],
): Required<EarlyFailure> {
  return {
    error: [1008, 4401, 4403].includes(event?.code)
      ? new SyncAccessError(documentPath)
      : new PreSyncDisconnectError(documentPath, 'none'),
    close: { code: event?.code ?? null, reason: event?.reason ?? null },
  };
}

function reportHeldClose(documentPath: string, close: RecordedClose): void {
  console.warn(
    `[syncPromise] ${documentPath} closed before sync (close ${close.code ?? '<none>'} "${close.reason ?? ''}"); waiting while the connection is ${cloudConnection()}`,
  );
  mark('ok/sync/close-held', {
    documentPath,
    mountId: getMountId(documentPath),
    closeCode: close.code,
    closeReason: close.reason,
    connection: cloudConnection(),
  });
}

function reportCloseRejection(documentPath: string, error: Error, close: RecordedClose): void {
  console.warn(
    `[syncPromise] ${documentPath} rejected: ${error.message} (close ${close.code ?? '<none>'} "${close.reason ?? ''}")`,
  );
  mark('ok/sync/reject', {
    documentPath,
    mountId: getMountId(documentPath),
    reason: 'pre-sync-disconnect',
    closeCode: close.code,
    closeReason: close.reason,
  });
}

export function trackSyncFailure(documentPath: string, provider: HocuspocusProvider): void {
  let redirected = false;
  const failed = ({ reason }: { reason: string }) => {
    const error = authenticationError(documentPath, reason, provider);
    if (error) {
      earlyFailures.set(provider, { error });
      notePageFailed(provider);
      const previous = cache.get(documentPath);
      if (
        error instanceof SyncPageSizeError &&
        previous?.provider === provider &&
        previous.resolved
      ) {
        detach(previous);
        const refused = makeRejectedSentinelEntry(createRejectedThenable<void>(error), provider);
        refusedEntries.set(refused, error);
        cache.set(documentPath, refused);
      } else if (
        !(error instanceof SyncCapacityError) &&
        previous?.provider === provider &&
        refusedEntries.get(previous) instanceof SyncCapacityError
      )
        invalidateSyncPromise(documentPath);
    } else if (reason !== COLLABORATION_REJECTION.temporarilyUnavailable) redirected = true;
  };
  const closed = ({ event }: onCloseParameters) => {
    if (redirected || earlyFailures.has(provider) || isPhysicalCollaborationClose(provider, event))
      return;
    const failure = closeFailure(documentPath, event);
    earlyFailures.set(provider, failure);
    if (failure.error instanceof SyncAccessError) notePageFailed(provider);
  };
  const accepted = (pageOpened: boolean) => {
    redirected = false;
    earlyFailures.delete(provider);
    failedPages.delete(provider);
    const entry = cache.get(documentPath);
    if (entry?.provider !== provider) return;
    const refusal = refusedEntries.get(entry);
    if (refusal === undefined || (!pageOpened && refusal instanceof SyncCapacityError)) return;
    invalidateSyncPromise(documentPath);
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

function savedCopyAtFailure(
  documentPath: string,
  provider: HocuspocusProvider,
): SavedCopyAtFailure {
  return localCopies.get(documentPath)?.provider === provider ? 'unusable' : 'none';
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
  documentPath: string,
  error: Error,
  provider: HocuspocusProvider,
  elapsedMs: number,
): void {
  const connection = connectionState(provider, elapsedMs);
  console.warn(
    `[syncPromise] ${documentPath} rejected: ${error.message} (server unreachable after ${elapsedMs}ms: ${describeConnection(connection)})`,
  );
  mark('ok/sync/reject', {
    documentPath,
    mountId: getMountId(documentPath),
    reason: 'server-unreachable',
    ...connection,
  });
}

function failIfOffline(entry: CacheEntry): void {
  if (cloudConnection() === 'offline') entry.failWithoutServer?.();
}

function openFromLocalCopy(documentPath: string): void {
  const entry = cache.get(documentPath);
  if (!entry || entry.settled || !isCloudBrain()) return;
  const copy = localCopies.get(documentPath);
  if (copy?.provider !== entry.provider) {
    failIfOffline(entry);
    return;
  }
  void copy.ready.then(
    (available) => {
      if (cache.get(documentPath) !== entry || entry.settled) return;
      if (available) resolveFromLocalCopy(documentPath);
      else failIfOffline(entry);
    },
    () => {},
  );
}

export function registerLocalCopy(
  documentPath: string,
  provider: HocuspocusProvider,
  ready: Promise<boolean>,
): void {
  if (!isCloudBrain()) return;
  const record: LocalCopy = { provider, ready, available: false };
  localCopies.set(documentPath, record);
  void ready.then(
    (available) => {
      if (localCopies.get(documentPath) !== record) return;
      record.available = available;
      openFromLocalCopy(documentPath);
    },
    () => {},
  );
}

export function forgetLocalCopy(documentPath: string, provider: HocuspocusProvider): void {
  if (localCopies.get(documentPath)?.provider === provider) localCopies.delete(documentPath);
}

function resolveFromLocalCopy(documentPath: string): boolean {
  const entry = cache.get(documentPath);
  if (!entry || entry.settled) return false;
  const copy = localCopies.get(documentPath);
  if (!copy || copy.provider !== entry.provider || !copy.available) return false;
  entry.settled = true;
  entry.resolved = true;
  const elapsed = Date.now() - entry.createdAt;
  console.log(`[syncPromise] ${documentPath} resolved from the local copy in ${elapsed}ms`);
  const mountId = getMountId(documentPath);
  mark('ok/sync/resolve', { documentPath, mountId, elapsedMs: elapsed, warm: false, local: true });
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.resolve();
  firstContent();
  if (mountId !== undefined) finalizeColdMountSpan(mountId);
  return true;
}

function settleWithLocalCopyOr(
  documentPath: string,
  provider: HocuspocusProvider,
  fail: () => void,
): void {
  const copy = localCopies.get(documentPath);
  if (!copy || copy.provider !== provider) {
    fail();
    return;
  }
  if (copy.available) {
    if (!resolveFromLocalCopy(documentPath)) fail();
    return;
  }
  let finished = false;
  const finish = (available: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(waitHandle);
    if (available && resolveFromLocalCopy(documentPath)) return;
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
  const reaped: Array<{ documentPath: string; elapsedMs: number }> = [];
  for (const [documentPath, entry] of cache) {
    if (entry.settled || now < entry.timeoutDeadline) continue;
    const elapsed = now - entry.createdAt;
    entry.settled = true;
    const error = new SyncTimeoutError(
      documentPath,
      elapsed,
      savedCopyAtFailure(documentPath, entry.provider),
    );
    cancelCollaborationSubscription(entry.provider);
    detach(entry);
    entry.reject(error);
    const reapMountId = getMountId(documentPath);
    if (reapMountId !== undefined) finalizeColdMountSpan(reapMountId);
    reaped.push({ documentPath, elapsedMs: elapsed });
  }
  if (reaped.length > 0) {
    const summary = reaped.map((r) => `${r.documentPath} (${r.elapsedMs}ms)`).join(', ');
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

export function syncPromise(documentPath: string, provider: HocuspocusProvider): Promise<void> {
  if (retiredSyncPromises.has(provider)) {
    return Promise.reject(new PreSyncDisconnectError(documentPath, 'none'));
  }
  return activeSyncPromise(documentPath, provider);
}

export function syncPromiseForSuspense(
  documentPath: string,
  provider: HocuspocusProvider,
): Promise<void> {
  return retiredSyncPromises.get(provider) ?? activeSyncPromise(documentPath, provider);
}

/**
 * Returning a pre-resolved promise here is what makes the "cold mount, warm content" path
 * (precedent #activity-suspense-use-promise(bounded-activity-mounts)) work — without this gate, every Activity-evicted-but-pool-resident revisit
 * would hang for 30s waiting on a listener that can never fire.
 */
function activeSyncPromise(documentPath: string, provider: HocuspocusProvider): Promise<void> {
  const existing = cache.get(documentPath);
  if (existing?.provider === provider) return existing.promise;
  if (existing) invalidateSyncPromise(documentPath);

  if (providersAwaitingCreate.has(provider)) {
    mark('ok/sync/create', { documentPath, mountId: getMountId(documentPath), warm: true });
    const promise = Promise.resolve();
    cache.set(documentPath, makeSentinelEntry(promise, provider));
    firstContent();
    return promise;
  }

  if (provider.synced) earlyFailures.delete(provider);
  const earlyFailure = earlyFailures.get(provider);
  if (earlyFailure && !(earlyFailure.error instanceof PreSyncDisconnectError)) {
    const earlyMountId = getMountId(documentPath);
    mark('ok/sync/create', { documentPath, mountId: earlyMountId, warm: false });
    if (earlyFailure.close)
      reportCloseRejection(documentPath, earlyFailure.error, earlyFailure.close);
    else console.warn(`[syncPromise] ${documentPath} rejected: ${earlyFailure.error.message}`);
    const promise = createRejectedThenable<void>(earlyFailure.error);
    const refused = makeRejectedSentinelEntry(promise, provider);
    refusedEntries.set(refused, earlyFailure.error);
    cache.set(documentPath, refused);
    if (earlyMountId !== undefined) finalizeColdMountSpan(earlyMountId);
    return promise;
  }

  const armed = armedRejections.get(documentPath);
  if (armed !== undefined) {
    armedRejections.delete(documentPath);
    const error =
      armed === 'timeout'
        ? new SyncTimeoutError(documentPath, 0, 'none')
        : new PreSyncDisconnectError(documentPath, 'none');
    console.warn(
      `[syncPromise] ${documentPath} rejected on creation (test hook, armed ${armed}): ${error.message}`,
    );
    mark('ok/sync/create', { documentPath, mountId: getMountId(documentPath), warm: false, armed });
    mark('ok/sync/reject', {
      documentPath,
      mountId: getMountId(documentPath),
      reason: `armed-${armed}`,
    });
    const promise = createRejectedThenable<void>(error);
    cache.set(documentPath, makeRejectedSentinelEntry(promise, provider));
    return promise;
  }

  if (provider.synced) {
    console.log(`[syncPromise] ${documentPath} resolved synchronously (warm provider)`);
    const warmMountId = getMountId(documentPath);
    mark('ok/sync/create', { documentPath, mountId: warmMountId, warm: true });
    mark('ok/sync/resolve', { documentPath, mountId: warmMountId, elapsedMs: 0, warm: true });
    mark.histogram(
      'ok/sync/resolve-elapsed-ms',
      warmMountId !== undefined
        ? { documentPath, mountId: warmMountId, warm: true }
        : { documentPath, warm: true },
      0,
    );
    const promise = Promise.resolve();
    cache.set(documentPath, makeSentinelEntry(promise, provider));
    firstContent();
    return promise;
  }

  const createdAt = Date.now();
  console.log(`[syncPromise] ${documentPath} waiting for sync`);
  const { promise, resolve: resolveFn, reject: rejectFn } = Promise.withResolvers<void>();

  const onSynced = () => {
    const entry = cache.get(documentPath);
    if (!entry || entry.settled) return;
    entry.transportRecovering = false;
    entry.settled = true;
    entry.resolved = true;
    const elapsed = Date.now() - entry.createdAt;
    console.log(`[syncPromise] ${documentPath} resolved in ${elapsed}ms`);
    const coldMountId = getMountId(documentPath);
    mark('ok/sync/resolve', {
      documentPath,
      mountId: coldMountId,
      elapsedMs: elapsed,
      warm: false,
    });
    mark.histogram(
      'ok/sync/resolve-elapsed-ms',
      coldMountId !== undefined ? { documentPath, mountId: coldMountId } : { documentPath },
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
        { 'doc.name': documentPath, elapsed_ms: elapsed },
        entry.createdAt,
        nowMs,
      );
      finalizeColdMountSpan(coldMountId, nowMs);
    }
  };

  const rejectBeforeSync = (pending: CacheEntry, error: Error, close: RecordedClose | null) => {
    const entry = cache.get(documentPath);
    if (!entry || entry.settled || entry !== pending) return;
    entry.settled = true;
    if (close === null)
      reportUnreachableRejection(documentPath, error, provider, Date.now() - entry.createdAt);
    else reportCloseRejection(documentPath, error, close);
    const closeMountId = getMountId(documentPath);
    detach(entry);
    if (!hasPendingEntries()) uninstallVisibilityHandler();
    entry.reject(error);
    if (closeMountId !== undefined) finalizeColdMountSpan(closeMountId);
  };

  let recoveryRedirectReceived = false;
  const onClose = ({ event }: onCloseParameters) => {
    if (recoveryRedirectReceived) return;
    if (isPhysicalCollaborationClose(provider, event)) {
      const pending = cache.get(documentPath);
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
    const pending = cache.get(documentPath);
    if (!pending || pending.settled) return;
    const accessRefused = [1008, 4401, 4403].includes(event?.code);
    const close = { code: event?.code ?? null, reason: event?.reason ?? null };
    if (accessRefused) {
      rejectBeforeSync(pending, new SyncAccessError(documentPath), close);
      return;
    }
    settleWithLocalCopyOr(documentPath, provider, () => {
      if (!isCloudBrain()) {
        rejectBeforeSync(pending, new PreSyncDisconnectError(documentPath, 'none'), close);
        return;
      }
      reportHeldClose(documentPath, close);
      failIfOffline(pending);
    });
  };

  const onAuthenticationFailed = ({ reason }: { reason: string }) => {
    if (
      cache.get(documentPath)?.provider !== provider ||
      reason === COLLABORATION_REJECTION.temporarilyUnavailable
    )
      return;
    const error = authenticationError(documentPath, reason, provider);
    if (!error) {
      recoveryRedirectReceived = true;
      return;
    }
    const refused = cache.get(documentPath);
    if (rejectSyncPromise(documentPath, error) && refused) refusedEntries.set(refused, error);
  };

  const armTimeout = (entry: CacheEntry, delayMs: number) => {
    if (entry.timeoutHandle !== null) clearTimeout(entry.timeoutHandle);
    let timeoutHandle: ReturnType<typeof setTimeout>;
    timeoutHandle = setTimeout(() => {
      const pending = cache.get(documentPath);
      if (!pending || pending.settled || pending !== entry) return;
      settleWithLocalCopyOr(documentPath, provider, () => {
        const current = cache.get(documentPath);
        if (
          !current ||
          current.settled ||
          current !== entry ||
          current.timeoutHandle !== timeoutHandle
        )
          return;
        current.settled = true;
        const elapsed = Date.now() - current.createdAt;
        const error = new SyncTimeoutError(
          documentPath,
          elapsed,
          savedCopyAtFailure(documentPath, provider),
        );
        const connection = isCloudBrain() ? connectionState(current.provider, elapsed) : null;
        console.warn(
          connection === null
            ? `[syncPromise] ${documentPath} rejected: ${error.message}`
            : `[syncPromise] ${documentPath} rejected: ${error.message} (${describeConnection(connection)})`,
        );
        const timeoutMountId = getMountId(documentPath);
        mark('ok/sync/reject', {
          documentPath,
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
      new PreSyncDisconnectError(documentPath, savedCopyAtFailure(documentPath, provider)),
      null,
    );

  if (isCloudBrain())
    entry.stopWatchingConnection = subscribeCloudConnection(() => openFromLocalCopy(documentPath));

  cache.set(documentPath, entry);
  provider.on('synced', onSynced);
  provider.on('close', onClose);
  provider.on('authenticationFailed', onAuthenticationFailed);

  installVisibilityHandler();

  mark('ok/sync/create', { documentPath, mountId: getMountId(documentPath), warm: false });

  if (earlyFailure) {
    settleWithLocalCopyOr(documentPath, provider, () => {
      if (isCloudBrain()) {
        reportHeldClose(documentPath, earlyFailure.close ?? { code: null, reason: null });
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

  queueMicrotask(() => openFromLocalCopy(documentPath));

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

export function syncPromiseHasResolved(documentPath: string): boolean {
  return cache.get(documentPath)?.resolved === true;
}

export function invalidateSyncPromise(documentPath: string): void {
  const entry = cache.get(documentPath);
  if (!entry) return;
  entry.settled = true;
  detach(entry);
  cache.delete(documentPath);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  const opened = entry.provider.synced;
  const refusal = refusedEntries.get(entry);
  if (refusal !== undefined) clearedRefusals.set(refusal, entry.provider);
  const watchers = entry.refusalWatchers;
  entry.refusalWatchers = undefined;
  for (const cleared of watchers ?? []) cleared(opened);
}

export function retireSyncPromise(documentPath: string, provider: HocuspocusProvider): void {
  retiredSyncPromises.set(provider, Promise.withResolvers<void>().promise);
  if (cache.get(documentPath)?.provider === provider) invalidateSyncPromise(documentPath);
}

type DocumentRefusal = Error & { readonly documentPath: string };

function refusedEntryFor(refusal: DocumentRefusal): CacheEntry | undefined {
  const entry = cache.get(refusal.documentPath);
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

export function rejectSyncPromise(documentPath: string, error: Error): boolean {
  const entry = cache.get(documentPath);
  if (!entry || entry.settled) return false;
  entry.settled = true;
  console.warn(`[syncPromise] ${documentPath} rejected: ${error.message}`);
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.reject(error);
  const rejectMountId = getMountId(documentPath);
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

export function __syncPromiseSettled(documentPath: string): boolean {
  return cache.get(documentPath)?.settled ?? false;
}

export function __syncPromiseCacheSize(): number {
  return cache.size;
}

export function __rejectSyncPromise(
  documentPath: string,
  kind: 'timeout' | 'disconnect' = 'timeout',
): boolean {
  const entry = cache.get(documentPath);
  if (!entry || entry.settled) return false;
  entry.settled = true;
  const elapsed = Date.now() - entry.createdAt;
  const error =
    kind === 'timeout'
      ? new SyncTimeoutError(
          documentPath,
          elapsed,
          savedCopyAtFailure(documentPath, entry.provider),
        )
      : new PreSyncDisconnectError(documentPath, savedCopyAtFailure(documentPath, entry.provider));
  console.warn(`[syncPromise] ${documentPath} force-rejected (test hook): ${error.message}`);
  cancelCollaborationSubscription(entry.provider);
  detach(entry);
  if (!hasPendingEntries()) uninstallVisibilityHandler();
  entry.reject(error);
  return true;
}

export function __test_armPendingRejection(
  documentPath: string,
  kind: 'timeout' | 'predisconnect' = 'timeout',
): void {
  armedRejections.set(documentPath, kind);
  console.warn(`[syncPromise] ${documentPath} armed for rejection on next creation (kind=${kind})`);
}

export function __test_clearArmedRejection(documentPath: string): boolean {
  return armedRejections.delete(documentPath);
}
