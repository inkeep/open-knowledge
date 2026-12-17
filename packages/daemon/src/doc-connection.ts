import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
import { FOLDER_SYNC_UPGRADE_REQUIRED } from '@inkeep/openknowledge-core/public-api';
import {
  type HocuspocusAuthRejectionReason,
  type HocuspocusAuthToken,
  parseAuthRejectionWire,
} from '@inkeep/openknowledge-server';
import { withSpan } from '@inkeep/openknowledge-server/telemetry';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  cancelRejoin,
  type RejoinBackoff,
  scheduleRejoin,
  trackDaemonProvider,
} from './collaboration-liveness.ts';
import { daemonPublicApi, isMissingDocument, publicApiFailure } from './public-api.ts';
import { guardDocMutations } from './source-only-guard.ts';
import { countBindRefusal, traceQueryParams } from './telemetry.ts';
import {
  CollaborationUnavailableError,
  DaemonAuthenticationError,
  type DaemonTransport,
  FolderSyncIdentityRefusedError,
  folderSyncSocketRefusalOf,
} from './transport.ts';

const DAEMON_WRITE_ORIGIN = Object.freeze({ kind: 'ok-daemon-source-write' });

const COLLAB_PATH = '/collab';

const DEFAULT_SYNC_TIMEOUT_MS = 10_000;

const UNSYNCED_CHANGES_EVENT = 'unsyncedChanges';

const SYNCED_EVENT = 'synced';

const AUTHENTICATION_FAILED_EVENT = 'authenticationFailed';

interface UnsyncedChangesPayload {
  readonly number: number;
}

interface AuthenticationFailedPayload {
  readonly reason: string;
}

export class DocNotFoundError extends Error {
  readonly documentPath: string;

  constructor(documentPath: string, serverUrl: string) {
    super(
      `Refusing to bind '${documentPath}': ${serverUrl} has no such document. ` +
        `A first connect to a non-existent document would create empty content and ` +
        `treat the daemon's first write as the whole document.`,
    );
    this.name = 'DocNotFoundError';
    this.documentPath = documentPath;
  }
}

export const RESIDENT_LIMIT_REASON = COLLABORATION_REJECTION.residentLimit;

const DOC_LINEAGE_MISMATCH_REASON = 'doc-lineage-mismatch' satisfies HocuspocusAuthRejectionReason;

function isLineageRefusal(reason: string): boolean {
  return parseAuthRejectionWire(reason).kind === DOC_LINEAGE_MISMATCH_REASON;
}

const DOC_DELETED_REASON = 'doc-deleted' satisfies HocuspocusAuthRejectionReason;

const RENAME_REDIRECT_REASON = 'rename-redirect' satisfies HocuspocusAuthRejectionReason;

export class DocRedirectedError extends Error {
  readonly documentPath: string;
  readonly target: string | null;

  constructor(documentPath: string, target: string | null) {
    super(
      target === null
        ? `Refusing to bind '${documentPath}': the server serves it under another name.`
        : `Refusing to bind '${documentPath}': the server serves it as '${target}'.`,
    );
    this.name = 'DocRedirectedError';
    this.documentPath = documentPath;
    this.target = target;
  }
}

type MovedAwayRefusal = DocNotFoundError | DocRedirectedError;

export function isMovedAwayRefusal(err: unknown): err is MovedAwayRefusal {
  return err instanceof DocNotFoundError || err instanceof DocRedirectedError;
}

function movedAwayRefusal(
  reason: string,
  documentPath: string,
  serverUrl: string,
): MovedAwayRefusal | null {
  const { kind, payload } = parseAuthRejectionWire(reason);
  if (kind === DOC_DELETED_REASON) return new DocNotFoundError(documentPath, serverUrl);
  if (kind === RENAME_REDIRECT_REASON) return new DocRedirectedError(documentPath, payload ?? null);
  return null;
}

const CLIENT_OUTDATED_REASON = 'client-outdated' satisfies HocuspocusAuthRejectionReason;

const REJOIN_BACKOFF_RESET_MS = 60_000;

function isClientOutdatedRefusal(reason: string): boolean {
  return parseAuthRejectionWire(reason).kind === CLIENT_OUTDATED_REASON;
}

export class DocLineageMismatchError extends Error {
  readonly documentPath: string;

  constructor(documentPath: string) {
    super(
      `Refusing to sync '${documentPath}': the cloud document at this path is no longer the one ` +
        `this copy came from (${DOC_LINEAGE_MISMATCH_REASON}).`,
    );
    this.name = 'DocLineageMismatchError';
    this.documentPath = documentPath;
  }
}

export class DocumentOpenFailedError extends Error {
  constructor(documentPath: string) {
    super(`The server couldn't open "${documentPath}".`);
    this.name = 'DocumentOpenFailedError';
  }
}

export class DocumentOpenTooLargeError extends Error {
  constructor(documentPath: string) {
    super(
      `Cannot sync "${documentPath}": the cloud page exceeds the 512 KiB open limit. Ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version.`,
    );
    this.name = 'DocumentOpenTooLargeError';
  }
}

export class ResidentLimitError extends CollaborationUnavailableError {
  constructor(documentPath: string) {
    super(
      documentPath,
      `Refusing to bind '${documentPath}': the cloud brain is already holding its maximum number ` +
        `of open documents (${RESIDENT_LIMIT_REASON}).`,
    );
    this.name = 'ResidentLimitError';
  }
}

export class LiveDocumentTooLargeError extends DocumentOpenTooLargeError {
  constructor(documentPath: string) {
    super(documentPath);
    this.name = 'LiveDocumentTooLargeError';
    this.message = `This local change would exceed the ${DOCUMENT_OPEN_BYTE_LIMIT / 1024} KiB editing limit. Your local file is kept. Split or reduce the file to sync it.`;
  }
}

export class LiveResidentLimitError extends ResidentLimitError {
  constructor(documentPath: string) {
    super(documentPath);
    this.name = 'LiveResidentLimitError';
    this.message =
      'This local change cannot sync while the shared editing capacity of the brain is full. Your local file is kept and sync can resume when capacity is available.';
  }
}

export type LiveEditRefusal = LiveDocumentTooLargeError | LiveResidentLimitError;

class DocumentAdmissionFence {
  readonly #assertAdmitted: (() => void) | undefined;
  readonly #listeners = new Set<(error: Error) => void>();
  error: Error | null = null;

  constructor(assertAdmitted: (() => void) | undefined) {
    this.#assertAdmitted = assertAdmitted;
  }

  check(): boolean {
    if (this.error !== null) return false;
    try {
      this.#assertAdmitted?.();
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
      for (const listener of this.#listeners) listener(this.error);
      return false;
    }
  }

  assert(): void {
    if (!this.check()) throw this.error;
  }

  subscribe(listener: (error: Error) => void): () => void {
    this.#listeners.add(listener);
    const error = this.error;
    if (error !== null)
      queueMicrotask(() => {
        if (this.#listeners.has(listener)) listener(error);
      });
    return () => {
      this.#listeners.delete(listener);
    };
  }
}

export interface BindConfig {
  readonly serverUrl: string;
  readonly documentPath: string;
  readonly path: string;
  readonly doc?: Y.Doc;
  readonly ownsDoc?: boolean;
  readonly syncTimeoutMs?: number;
  readonly creationConfirmed?: true;
  readonly existenceTimeoutMs?: number;
  readonly transport?: DaemonTransport;
  readonly liveness?: CollaborationLiveness;
  readonly beforeConnect?: () => void;
  readonly assertAdmitted?: () => void;
}

export class GuardedDocConnection {
  readonly documentPath: string;
  readonly #serverUrl: string;
  readonly #doc: Y.Doc;
  readonly #provider: HocuspocusProvider;
  readonly #guardedDoc: Y.Doc;
  readonly #ownsDoc: boolean;
  readonly #lineageListeners = new Set<() => void>();
  #lineageRefused = false;
  #connectionSynced = false;
  #liveEditRefusal: LiveEditRefusal | null = null;
  readonly #liveEditRefusalListeners = new Set<(error: LiveEditRefusal) => void>();
  #removed: DocNotFoundError | DocRedirectedError | null = null;
  readonly #unsettleableListeners = new Set<() => void>();
  readonly #rejoin: RejoinBackoff = { attempts: 0, timer: undefined };
  #lastRejoinAt = Number.NEGATIVE_INFINITY;
  #confirmedSource: string | null = null;
  #heldLocalState: boolean;
  #destroyed = false;
  readonly #transport: DaemonTransport | undefined;
  readonly #admission: DocumentAdmissionFence;
  readonly #unsubscribeAdmission: () => void;

  constructor(
    documentPath: string,
    serverUrl: string,
    doc: Y.Doc,
    provider: HocuspocusProvider,
    ownsDoc: boolean,
    admission: DocumentAdmissionFence,
    transport?: DaemonTransport,
  ) {
    this.documentPath = documentPath;
    this.#serverUrl = serverUrl;
    this.#doc = doc;
    this.#provider = provider;
    this.#ownsDoc = ownsDoc;
    this.#transport = transport;
    this.#guardedDoc = guardDocMutations(doc);
    this.#heldLocalState = doc.store.clients.size > 0;
    doc.on('beforeTransaction', this.#onBeforeTransaction);
    this.#admission = admission;
    this.#unsubscribeAdmission = admission.subscribe(() => {
      this.#provider.detach();
      this.#provider.disconnect();
    });
    provider.on(AUTHENTICATION_FAILED_EVENT, this.#onAuthenticationFailed);
    provider.on(SYNCED_EVENT, this.#onSynced);
    provider.on('status', this.#onStatus);
    provider.on('disconnect', this.#resetConnection);
    provider.on('close', this.#onClose);
    provider.on(UNSYNCED_CHANGES_EVENT, this.#confirmSource);
    doc.on('update', this.#onDocUpdate);
  }

  readonly #onAuthenticationFailed = ({ reason }: AuthenticationFailedPayload): void => {
    if (reportFolderSyncSocketRefusal(this.#transport, this.#provider, reason) !== null) return;
    if (isClientOutdatedRefusal(reason)) {
      this.#provider.detach();
      this.#transport?.reportClientOutdated?.();
      return;
    }
    const movedAway = movedAwayRefusal(reason, this.documentPath, this.#serverUrl);
    if (movedAway !== null) {
      this.#markRemoved(movedAway);
      return;
    }
    if (this.#lineageRefused || this.#liveEditRefusal !== null) return;
    if (
      this.#connectionSynced &&
      this.hasUnsyncedChanges &&
      (reason === COLLABORATION_REJECTION.documentOpenTooLarge || reason === RESIDENT_LIMIT_REASON)
    ) {
      const error =
        reason === RESIDENT_LIMIT_REASON
          ? new LiveResidentLimitError(this.documentPath)
          : new LiveDocumentTooLargeError(this.documentPath);
      this.#liveEditRefusal = error;
      this.#provider.detach();
      for (const listener of this.#liveEditRefusalListeners) listener(error);
      this.#notifyUnsettleable();
      return;
    }
    if (!isLineageRefusal(reason)) return;
    this.#lineageRefused = true;
    for (const listener of this.#lineageListeners) listener();
    this.#notifyUnsettleable();
  };

  #settleRefusal(): Error | null {
    return (
      this.#admission.error ??
      this.#removed ??
      this.#liveEditRefusal ??
      (this.#lineageRefused ? new DocLineageMismatchError(this.documentPath) : null)
    );
  }

  #notifyUnsettleable(): void {
    for (const listener of this.#unsettleableListeners) listener();
  }

  #markRemoved(removed: DocNotFoundError | DocRedirectedError): void {
    if (this.#removed !== null || this.#destroyed) return;
    this.#removed = removed;
    this.#provider.detach();
    this.#provider.disconnect();
    this.#notifyUnsettleable();
  }

  readonly #resetConnection = (): void => {
    this.#connectionSynced = false;
  };
  readonly #onClose = (): void => {
    this.#resetConnection();
    if (this.#provider.configuration.websocketProvider.status !== 'connected') return;
    const now = Date.now();
    if (now - this.#lastRejoinAt > REJOIN_BACKOFF_RESET_MS) this.#rejoin.attempts = 0;
    this.#lastRejoinAt = now;
    scheduleRejoin(
      this.#provider,
      this.#rejoin,
      () =>
        !this.#destroyed &&
        this.#removed === null &&
        this.#admission.error === null &&
        !this.#lineageRefused &&
        this.#liveEditRefusal === null &&
        this.#provider.configuration.websocketProvider.status === 'connected',
    );
  };

  readonly #onStatus = ({ status }: { status: string }): void => {
    if (status === 'connecting' || status === 'disconnected') this.#resetConnection();
  };
  readonly #onSynced = (): void => {
    this.#connectionSynced = this.isSynced;
    this.#confirmSource();
  };

  readonly #onBeforeTransaction = (transaction: Y.Transaction): void => {
    if (transaction.origin !== this.#provider) this.#heldLocalState = true;
  };

  readonly #onDocUpdate = (_update: Uint8Array, origin: unknown): void => {
    if (origin === this.#provider) this.#confirmSource();
  };

  readonly #confirmSource = (): void => {
    if (
      this.#admission.error !== null ||
      this.#lineageRefused ||
      this.#liveEditRefusal !== null ||
      !this.isSynced ||
      (this.hasUnsyncedChanges && this.#heldLocalState)
    )
      return;
    this.#confirmedSource = this.readSource();
  };

  get admissionRefusal(): Error | null {
    return this.#admission.error;
  }

  onAdmissionRefused(listener: (error: Error) => void): () => void {
    return this.#admission.subscribe(listener);
  }

  get lineageRefused(): boolean {
    return this.#lineageRefused;
  }

  get liveEditRefusal(): LiveEditRefusal | null {
    return this.#liveEditRefusal;
  }

  onLiveEditRefused(listener: (error: LiveEditRefusal) => void): () => void {
    this.#liveEditRefusalListeners.add(listener);
    const refusal = this.#liveEditRefusal;
    if (refusal !== null)
      queueMicrotask(() => {
        if (this.#liveEditRefusalListeners.has(listener)) listener(refusal);
      });
    return () => {
      this.#liveEditRefusalListeners.delete(listener);
    };
  }

  get confirmedSource(): string | null {
    return this.#confirmedSource;
  }

  onLineageRefused(listener: () => void): () => void {
    this.#lineageListeners.add(listener);
    if (this.#lineageRefused) {
      queueMicrotask(() => {
        if (this.#lineageListeners.has(listener)) listener();
      });
    }
    return () => {
      this.#lineageListeners.delete(listener);
    };
  }

  get guardedDoc(): Y.Doc {
    return this.#guardedDoc;
  }

  readSource(): string {
    return this.#doc.getText('source').toString();
  }

  observeServerSourceChange(listener: () => void): () => void {
    const source = this.#doc.getText('source');
    const handler = (_event: Y.YTextEvent, transaction: Y.Transaction): void => {
      if (transaction.origin === DAEMON_WRITE_ORIGIN) return;
      listener();
    };
    source.observe(handler);
    return () => source.unobserve(handler);
  }

  transactSource(mutator: (source: Y.Text) => void): void {
    this.#admission.assert();
    this.#doc.transact(() => mutator(this.#doc.getText('source')), DAEMON_WRITE_ORIGIN);
  }

  snapshot(): Uint8Array {
    return Y.encodeStateAsUpdate(this.#doc);
  }

  containsUpdate(update: Uint8Array): boolean {
    return Y.snapshotContainsUpdate(Y.snapshot(this.#doc), update);
  }

  get isSynced(): boolean {
    return this.#provider.isSynced;
  }

  get hasUnsyncedChanges(): boolean {
    return this.#provider.hasUnsyncedChanges;
  }

  onUnsyncedChanges(listener: (count: number) => void): () => void {
    const handler = (payload: UnsyncedChangesPayload): void => listener(payload.number);
    this.#provider.on(UNSYNCED_CHANGES_EVENT, handler);
    return () => {
      this.#provider.off(UNSYNCED_CHANGES_EVENT, handler);
    };
  }

  onSynced(listener: () => void): () => void {
    const handler = (): void => listener();
    this.#provider.on(SYNCED_EVENT, handler);
    return () => {
      this.#provider.off(SYNCED_EVENT, handler);
    };
  }

  waitForIdle(timeoutMs: number): Promise<void> {
    const refused = this.#settleRefusal();
    if (refused !== null) return Promise.reject(refused);
    if (this.isSynced && !this.hasUnsyncedChanges) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.#provider.off(UNSYNCED_CHANGES_EVENT, finish);
        this.#provider.off(SYNCED_EVENT, finish);
        unsubscribeAdmission();
        this.#unsettleableListeners.delete(onUnsettleable);
      };
      const finish = (): void => {
        if (!this.isSynced || this.hasUnsyncedChanges) return;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(`Timed out after ${timeoutMs}ms waiting for '${this.documentPath}' to settle.`),
        );
      }, timeoutMs);
      const unsubscribeAdmission = this.#admission.subscribe((error) => {
        cleanup();
        reject(error);
      });
      const onUnsettleable = (): void => {
        const refusal = this.#settleRefusal();
        if (refusal === null) return;
        cleanup();
        reject(refusal);
      };
      this.#unsettleableListeners.add(onUnsettleable);
      this.#provider.on(UNSYNCED_CHANGES_EVENT, finish);
      this.#provider.on(SYNCED_EVENT, finish);
      finish();
    });
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    cancelRejoin(this.#rejoin);
    this.#unsubscribeAdmission();
    this.#lineageListeners.clear();
    this.#liveEditRefusalListeners.clear();
    this.#unsettleableListeners.clear();
    this.#doc.off('update', this.#onDocUpdate);
    this.#doc.off('beforeTransaction', this.#onBeforeTransaction);
    this.#provider.destroy();
    if (this.#ownsDoc) this.#doc.destroy();
  }
}

function claimSyncedLineage(doc: Y.Doc): string {
  const epoch = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' && epoch.length > 0
    ? JSON.stringify({
        expectedDocLineageEpoch: epoch,
        understandsPageOpenLimit: true,
        clientConnectionType: 'folder_sync',
      } satisfies HocuspocusAuthToken)
    : JSON.stringify({
        understandsPageOpenLimit: true,
        clientConnectionType: 'folder_sync',
      } satisfies HocuspocusAuthToken);
}

export async function bindGuardedDoc(config: BindConfig): Promise<GuardedDocConnection> {
  const { serverUrl, documentPath } = config;
  return withSpan('daemon.room.bind', { attributes: { 'doc.name': documentPath } }, async () => {
    const ownsDoc = config.ownsDoc ?? config.doc === undefined;
    let doc = config.doc;
    let connection: GuardedDocConnection | undefined;
    try {
      if (!config.creationConfirmed)
        await assertServerDocExists(
          serverUrl,
          documentPath,
          config.path,
          withDeadline(config.transport, config.existenceTimeoutMs),
        );
      const admission = new DocumentAdmissionFence(config.assertAdmitted);
      admission.assert();
      config.beforeConnect?.();
      doc ??= new Y.Doc();
      const boundDoc = doc;
      const Base: new (url: string) => WebSocket = config.transport?.WebSocketPolyfill ?? WebSocket;
      class AdmittedWebSocket extends Base {
        override send(
          data: Parameters<WebSocket['send']>[0],
          optionsOrCallback?: Parameters<WebSocket['send']>[1] | ((error?: Error) => void),
          callback?: (error?: Error) => void,
        ): void {
          if (!admission.check()) return;
          if (typeof optionsOrCallback === 'function' || optionsOrCallback === undefined)
            super.send(data, optionsOrCallback);
          else super.send(data, optionsOrCallback, callback);
        }
      }
      const providerOptions = {
        url: traceQueryParams(deriveCollabUrl(serverUrl)),
        name: documentPath,
        document: doc,
        awareness: null,
        WebSocketPolyfill: AdmittedWebSocket,
        token: () =>
          config.transport
            ? claimSyncedLineage(boundDoc)
            : JSON.stringify({ clientConnectionType: 'folder_sync' } satisfies HocuspocusAuthToken),
      };
      const provider = new HocuspocusProvider(providerOptions);
      if (config.transport)
        applyCollaborationReconnectBackoff(provider.configuration.websocketProvider);
      if (config.liveness) trackDaemonProvider(config.liveness, provider);
      connection = new GuardedDocConnection(
        documentPath,
        serverUrl,
        doc,
        provider,
        ownsDoc,
        admission,
        config.transport,
      );

      await waitForSync(
        provider,
        serverUrl,
        documentPath,
        config.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
        config.transport,
        admission,
      );
      return connection;
    } catch (err) {
      if (connection !== undefined) connection.destroy();
      else if (ownsDoc) doc?.destroy();
      if (err instanceof DocNotFoundError) countBindRefusal();
      throw err;
    }
  });
}

async function assertServerDocExists(
  serverUrl: string,
  documentPath: string,
  path: string,
  transport?: DaemonTransport,
): Promise<void> {
  const { client, projectId: brainId, requestId } = daemonPublicApi(serverUrl, transport);
  try {
    await client.brains.documents.lookup({ brainId, path });
  } catch (err) {
    if (isMissingDocument(err)) throw new DocNotFoundError(documentPath, serverUrl);
    throw publicApiFailure(err, `Existence check for '${documentPath}'`, requestId);
  }
}

function withDeadline(
  transport: DaemonTransport | undefined,
  timeoutMs: number | undefined,
): DaemonTransport | undefined {
  if (timeoutMs === undefined) return transport;
  const send = transport?.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  return {
    ...transport,
    fetch: (input, init) => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = init?.signal == null ? deadline : AbortSignal.any([init.signal, deadline]);
      return send(input, { ...init, signal });
    },
  };
}

function reportFolderSyncSocketRefusal(
  transport: DaemonTransport | undefined,
  provider: HocuspocusProvider,
  reason: string,
): ReturnType<typeof folderSyncSocketRefusalOf> {
  const refused = folderSyncSocketRefusalOf(reason);
  if (refused === null) return null;
  const socket = provider.configuration.websocketProvider.webSocket;
  transport?.reportFolderSyncRefused?.({
    ...refused,
    binding: transport.folderSyncBindingOf?.(socket) ?? null,
  });
  return refused;
}

export function deriveCollabUrl(serverUrl: string): string {
  const wsBase = trimTrailingSlash(serverUrl).replace(/^http(s?):\/\//, 'ws$1://');
  return `${wsBase}${COLLAB_PATH}`;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function waitForSync(
  provider: HocuspocusProvider,
  serverUrl: string,
  documentPath: string,
  timeoutMs: number,
  transport: DaemonTransport | undefined,
  admission: DocumentAdmissionFence,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      provider.off('synced', finish);
      provider.off(AUTHENTICATION_FAILED_EVENT, onAuthenticationFailed);
      unsubscribeTransport?.();
      unsubscribeAdmission();
      return true;
    };
    const finish = (): void => {
      if (settle()) resolve();
    };
    const fail = (err: Error): void => {
      if (settle()) reject(err);
    };
    const onAuthenticationFailed = (payload: AuthenticationFailedPayload): void => {
      const refused = reportFolderSyncSocketRefusal(transport, provider, payload.reason);
      if (refused !== null) {
        fail(new FolderSyncIdentityRefusedError(refused));
        return;
      }
      if (isClientOutdatedRefusal(payload.reason)) {
        fail(
          new FolderSyncIdentityRefusedError({ kind: FOLDER_SYNC_UPGRADE_REQUIRED, cause: null }),
        );
        return;
      }
      if (isLineageRefusal(payload.reason)) {
        fail(new DocLineageMismatchError(documentPath));
        return;
      }
      if (payload.reason === COLLABORATION_REJECTION.documentOpenFailed) {
        fail(new DocumentOpenFailedError(documentPath));
        return;
      }
      if (payload.reason === COLLABORATION_REJECTION.documentOpenTooLarge) {
        fail(new DocumentOpenTooLargeError(documentPath));
        return;
      }
      if (payload.reason === RESIDENT_LIMIT_REASON) {
        fail(new ResidentLimitError(documentPath));
        return;
      }
      if (payload.reason === COLLABORATION_REJECTION.temporarilyUnavailable) {
        fail(new CollaborationUnavailableError(documentPath));
        return;
      }
      const movedAway = movedAwayRefusal(payload.reason, documentPath, serverUrl);
      if (movedAway !== null) {
        fail(movedAway);
        return;
      }
      fail(
        new DaemonAuthenticationError(
          `Cloud authentication failed while syncing '${documentPath}': ${payload.reason}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      fail(new Error(`Timed out after ${timeoutMs}ms syncing '${documentPath}'.`));
    }, timeoutMs);
    const unsubscribeTransport = transport?.onAuthFailure?.((err) => fail(err));
    const unsubscribeAdmission = admission.subscribe(fail);
    provider.on('synced', finish);
    provider.on(AUTHENTICATION_FAILED_EVENT, onAuthenticationFailed);
    if (provider.isSynced) finish();
  });
}
