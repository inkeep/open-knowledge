import { WebSocketStatus } from '@hocuspocus/provider';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import type * as Y from 'yjs';
import { baseWithTail, localItemsWithBase } from '@/lib/browser-storage/scoped-names';
import {
  localItem,
  type StoredItem,
  sessionItem,
  type WebStorageItem,
} from '@/lib/browser-storage/web-storage';
import type { PendingDraftChange } from './pending-draft-moves';
import type { ProviderPool } from './provider-pool';

type ActivePoolEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

export const PENDING_LEASE_MS = 5_000;

const PASS_MS = 250;
export const UNREADABLE_PASS_MAX_MS = 2_000;
export const DRAIN_TIMEOUT_MS = 10_000;
export const CLEANUP_RETRY_MAX_MS = 30_000;

const PENDING_DOCUMENTS_BASE = 'pending-documents-v1';
const SAVED_MARKERS_BASE = 'saved-pending-markers-v1';

export function pendingDocumentsRecord(
  scope: ScopedStorageScope,
  branch: string,
): WebStorageItem | undefined {
  return localItem(baseWithTail(PENDING_DOCUMENTS_BASE, [branch]), scope);
}

export function pendingDocumentsRecords(scope: ScopedStorageScope): readonly StoredItem[] {
  return localItemsWithBase(PENDING_DOCUMENTS_BASE, scope).map(({ item }) => item);
}

export function savedMarkersRecord(
  scope: ScopedStorageScope,
  branch: string,
): WebStorageItem | undefined {
  return sessionItem(baseWithTail(SAVED_MARKERS_BASE, [branch]), scope);
}

export interface PendingDocumentsSlot {
  readonly key: string;
  readonly record: WebStorageItem;
  readonly savedMarkers?: StoredItem;
}

function markRevision(now: number): string {
  return `${now}.${randomUUID()}`;
}

function revisionAge(revision: string, now: number): number {
  const separator = revision.indexOf('.');
  const markedAt = Number(revision.slice(0, separator));
  return separator > 0 && Number.isSafeInteger(markedAt) && markedAt <= now
    ? now - markedAt
    : Number.POSITIVE_INFINITY;
}

function storedLease(revision: string | undefined, now: number): StoredPendingLease {
  if (revision === undefined) return 'none';
  if (revision.startsWith('0.')) return 'released';
  return revisionAge(revision, now) < PENDING_LEASE_MS ? 'live' : 'stale';
}

function editOriginLabel(origin: unknown): string {
  if (origin === null || origin === undefined) return 'none';
  if (typeof origin === 'symbol') return origin.description ?? 'symbol';
  if (typeof origin === 'object' && 'kind' in origin && typeof origin.kind === 'string')
    return origin.kind;
  return typeof origin;
}

type StoredPendingLease = 'live' | 'stale' | 'released' | 'none' | 'unreadable';

export interface PendingDocumentDiagnostic {
  readonly storedLease: StoredPendingLease;
  readonly editedHere: { readonly agoMs: number; readonly origin: string } | null;
}

interface PendingDocumentSyncHost {
  slot: () => PendingDocumentsSlot | null;
  entry: (documentPath: string) => ActivePoolEntry | undefined;
  open: (documentPath: string) => ActivePoolEntry | null;
  isMounted: (documentPath: string) => boolean;
  isShown: (documentPath: string) => boolean;
  blocked: (documentPath: string, entry?: ActivePoolEntry) => boolean;
  connect: (entry: ActivePoolEntry) => void;
  suspend: (entry: ActivePoolEntry) => void;
  release: (entry: ActivePoolEntry) => void;
  changed: () => void;
  isLocalEdit: (origin: unknown, transaction: Y.Transaction) => boolean;
}

type DrainOutcome = 'saved' | 'expired' | 'not-loaded';

interface Drain {
  entry: ActivePoolEntry;
  revision: string;
  opened: boolean;
  startedAt: number;
  handshakeSent: boolean;
  hydrated: boolean;
  loading: boolean;
}

function parsePendingRecord(read: () => string | null | undefined): Map<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(read() ?? '{}');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed).filter((row): row is [string, string] => typeof row[1] === 'string'),
    );
  } catch (error) {
    if (error instanceof DOMException) return null;
    console.warn('[pending-document-sync] reading pending documents failed', error);
    return new Map();
  }
}

function parseSavedMarkers(item: StoredItem | undefined): Map<string, Set<string>> {
  try {
    const parsed: unknown = JSON.parse(item?.read() ?? '{}');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed).flatMap(([documentPath, revisions]) =>
        Array.isArray(revisions)
          ? [
              [
                documentPath,
                new Set(
                  revisions.filter((revision): revision is string => typeof revision === 'string'),
                ),
              ] as const,
            ]
          : [],
      ),
    );
  } catch (error) {
    if (!(error instanceof DOMException))
      console.warn('[pending-document-sync] reading saved pending markers failed', error);
    return new Map();
  }
}

function readPendingRecord(record: StoredItem | undefined): Map<string, string> {
  return parsePendingRecord(() => record?.read()) ?? new Map();
}

function writePendingRecord(record: StoredItem | undefined, records: Map<string, string>): boolean {
  if (record?.write(JSON.stringify(Object.fromEntries(records)))) return true;
  console.warn('[pending-document-sync] saving pending documents failed');
  return false;
}

export function markPendingDocuments(
  record: StoredItem | undefined,
  documentPaths: readonly string[],
): boolean {
  const records = readPendingRecord(record);
  for (const documentPath of documentPaths) records.set(documentPath, markRevision(0));
  return writePendingRecord(record, records);
}

export function movePendingDocumentRecord(
  record: StoredItem | undefined,
  fromDocumentPath: string,
  toDocumentPath: string,
): boolean {
  const records = readPendingRecord(record);
  const revision = records.get(fromDocumentPath);
  if (revision === undefined) return true;
  records.delete(fromDocumentPath);
  records.set(toDocumentPath, records.get(toDocumentPath) ?? revision);
  return writePendingRecord(record, records);
}

export function dropPendingDocumentRecord(
  record: StoredItem | undefined,
  documentPath: string,
): boolean {
  const records = readPendingRecord(record);
  if (!records.delete(documentPath)) return true;
  return writePendingRecord(record, records);
}

export function forgetPendingDocuments(record: StoredItem | undefined): boolean {
  if (record === undefined || record.remove()) return true;
  console.warn('[pending-document-sync] clearing pending documents failed');
  return false;
}

export class PendingDocumentSync {
  private readonly pending = new Map<string, string>();
  private readonly localRevisions = new Map<string, string>();
  private readonly writtenRevisions = new Map<string, string>();
  private readonly adoptedRevisions = new Map<string, string>();
  private readonly lastEdits = new Map<string, { readonly at: number; readonly origin: string }>();
  private readonly drains = new Map<string, Drain>();
  private readonly retries = new Map<string, { after: number; delay: number }>();
  private readonly openedEntries = new Map<string, ActivePoolEntry>();
  private readonly listed = new Map<string, string | null>();
  private readonly loadedRevisions = new WeakMap<ActivePoolEntry, Set<string>>();
  private readonly loadingRevisions = new WeakMap<ActivePoolEntry, Set<string>>();
  private readonly savedMarkers = new Map<string, Set<string>>();
  private cleanupDue = 0;
  private cleanupDelay = PASS_MS;
  private removalsUnreported = false;
  private reportedUnreadable = '';
  private unreadablePassMs = PASS_MS;
  private scopeKey: string | null = null;
  private stopWatchingRecord: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDue = 0;
  private disposed = false;
  private readonly onOnline = () => this.wake();
  private readonly onPageHide = () => this.releaseLeases();
  private readonly host: PendingDocumentSyncHost;

  constructor(host: PendingDocumentSyncHost) {
    this.host = host;
    globalThis.addEventListener?.('online', this.onOnline);
    globalThis.addEventListener?.('pagehide', this.onPageHide);
  }

  private refreshScope(): void {
    const slot = this.host.slot();
    const key = slot?.key ?? null;
    if (key === this.scopeKey) return;
    this.stopWatchingRecord?.();
    this.stopWatchingRecord = slot?.record.watch(() => this.schedule(0));
    if (this.scopeKey !== null) {
      for (const [documentPath, drain] of this.drains) this.finish(documentPath, drain);
      this.pending.clear();
      this.localRevisions.clear();
      this.writtenRevisions.clear();
      this.adoptedRevisions.clear();
      this.lastEdits.clear();
      this.openedEntries.clear();
      this.retries.clear();
      this.listed.clear();
      this.savedMarkers.clear();
      this.removalsUnreported = false;
      this.reportedUnreadable = '';
      this.unreadablePassMs = PASS_MS;
    }
    this.cleanupDue = 0;
    this.cleanupDelay = PASS_MS;
    this.scopeKey = key;
    for (const [documentPath, revisions] of parseSavedMarkers(slot?.savedMarkers))
      this.savedMarkers.set(documentPath, revisions);
  }

  private readUnlessRefused(): Map<string, string> | null {
    const stored = parsePendingRecord(() => this.host.slot()?.record.readOrThrow());
    if (stored !== null && this.savedMarkers.size > 0) this.clearSavedMarkers(stored);
    return stored;
  }

  private clearSavedMarkers(stored: Map<string, string>): void {
    const before = this.savedMarkers.size;
    const owed: string[] = [];
    for (const [documentPath, revisions] of this.savedMarkers) {
      const revision = stored.get(documentPath);
      if (revision === undefined || !revisions.has(revision)) {
        this.savedMarkers.delete(documentPath);
        continue;
      }
      stored.delete(documentPath);
      owed.push(documentPath);
    }
    if (owed.length > 0 && performance.now() >= this.cleanupDue && this.writeCleanup(stored))
      for (const documentPath of owed) this.savedMarkers.delete(documentPath);
    if (this.savedMarkers.size !== before) this.storeSavedMarkers();
  }

  private writeCleanup(records: Map<string, string>): boolean {
    if (this.write(records)) {
      this.cleanupDue = 0;
      this.cleanupDelay = PASS_MS;
      return true;
    }
    this.cleanupDue = performance.now() + this.cleanupDelay;
    this.cleanupDelay = Math.min(this.cleanupDelay * 2, CLEANUP_RETRY_MAX_MS);
    return false;
  }

  private queueSavedMarkers(documentPath: string, revisions: ReadonlySet<string>): void {
    const queued = this.savedMarkers.get(documentPath) ?? new Set<string>();
    for (const revision of revisions) queued.add(revision);
    this.savedMarkers.set(documentPath, queued);
    this.storeSavedMarkers();
  }

  private storeSavedMarkers(): void {
    const item = this.host.slot()?.savedMarkers;
    if (item === undefined) return;
    if (this.savedMarkers.size === 0) item.remove();
    else
      item.write(
        JSON.stringify(
          Object.fromEntries(
            [...this.savedMarkers].map(([documentPath, revisions]) => [
              documentPath,
              [...revisions],
            ]),
          ),
        ),
      );
  }

  private read(): Map<string, string> {
    return this.readUnlessRefused() ?? new Map();
  }

  private write(records: Map<string, string>): boolean {
    const slot = this.host.slot();
    if (slot === null) return false;
    return writePendingRecord(slot.record, records);
  }

  track(entry: ActivePoolEntry): void {
    this.refreshScope();
    const document = entry.provider.document;
    const onUpdate = (
      _update: Uint8Array,
      origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ): void => {
      if (!this.host.isLocalEdit(origin, transaction)) return;
      this.lastEdits.set(entry.documentPath, { at: Date.now(), origin: editOriginLabel(origin) });
      this.mark(entry.documentPath);
      this.schedule();
    };
    const onUnsyncedChanges = () => this.schedule();
    document.on('update', onUpdate);
    entry.provider.on('unsyncedChanges', onUnsyncedChanges);
    entry.provider.on('synced', this.onOnline);
    entry.provider.on('destroy', () => {
      document.off('update', onUpdate);
      entry.provider.off('unsyncedChanges', onUnsyncedChanges);
      entry.provider.off('synced', this.onOnline);
    });
  }

  private mark(documentPath: string): string {
    const stored = this.readUnlessRefused();
    if (stored !== null) this.observeRecord(stored, [documentPath]);
    const revision = markRevision(Date.now());
    this.pending.set(documentPath, revision);
    this.localRevisions.set(documentPath, revision);
    this.adoptedRevisions.delete(documentPath);
    const records = stored ?? new Map<string, string>();
    records.set(documentPath, revision);
    if (this.write(records)) this.writtenRevisions.set(documentPath, revision);
    this.host.changed();
    return revision;
  }

  private releaseLeases(): void {
    this.refreshScope();
    if (this.localRevisions.size === 0) return;
    const records = this.read();
    for (const documentPath of this.localRevisions.keys()) {
      const revision = markRevision(0);
      this.pending.set(documentPath, revision);
      this.localRevisions.set(documentPath, revision);
      records.set(documentPath, revision);
    }
    if (!this.write(records)) return;
    for (const [documentPath, revision] of this.localRevisions)
      this.writtenRevisions.set(documentPath, revision);
  }

  hasWaitingDocuments(): boolean {
    return this.waitingPaths().length > 0;
  }

  reservePendingDrain(): boolean {
    this.tick();
    return this.drains.size > 0;
  }

  pendingPaths(): string[] {
    this.refreshScope();
    return [...new Set([...this.pending.keys(), ...this.read().keys()])];
  }

  waitingPaths(): string[] {
    this.refreshScope();
    const stored = this.readUnlessRefused();
    if (stored === null) {
      for (const documentPath of this.pending.keys())
        if (!this.listed.has(documentPath)) this.listed.set(documentPath, null);
    } else {
      this.retireRemovedFromRecord(stored);
      this.observeRecord(stored, [...this.pending.keys(), ...stored.keys()]);
      if (this.removalsUnreported) this.schedule(0);
    }
    return [...new Set([...this.pending.keys(), ...this.listed.keys()])];
  }

  unreadablePaths(): string[] {
    this.refreshScope();
    return this.unreadableIn(this.readUnlessRefused());
  }

  private unreadableIn(stored: ReadonlyMap<string, string> | null): string[] {
    if (stored !== null) return [];
    return [...this.listed.keys()].filter((documentPath) => !this.pending.has(documentPath));
  }

  private observeRecord(
    stored: ReadonlyMap<string, string>,
    documentPaths: Iterable<string>,
  ): void {
    for (const documentPath of documentPaths) {
      const revision = stored.get(documentPath);
      if (revision === undefined) this.listed.set(documentPath, null);
      else if (revision !== this.localRevisions.get(documentPath))
        this.listed.set(documentPath, revision);
      else if (!this.listed.has(documentPath)) this.listed.set(documentPath, null);
    }
  }

  private retireRemovedFromRecord(stored: ReadonlyMap<string, string>): void {
    for (const documentPath of this.listed.keys()) {
      if (this.pending.has(documentPath) || stored.has(documentPath)) continue;
      this.listed.delete(documentPath);
      this.removalsUnreported = true;
    }
  }

  diagnostic(documentPath: string): PendingDocumentDiagnostic | null {
    this.refreshScope();
    const stored = this.readUnlessRefused();
    const waiting =
      this.pending.has(documentPath) || (stored === null ? this.listed : stored).has(documentPath);
    if (!waiting) return null;
    const now = Date.now();
    const edit = this.lastEdits.get(documentPath);
    return {
      storedLease: stored === null ? 'unreadable' : storedLease(stored.get(documentPath), now),
      editedHere: edit === undefined ? null : { agoMs: now - edit.at, origin: edit.origin },
    };
  }

  isDraining(documentPath: string): boolean {
    return this.drains.has(documentPath);
  }

  private dropDocumentState(documentPath: string): void {
    const entry = this.host.entry(documentPath);
    if (entry !== undefined) this.loadedRevisions.delete(entry);
    this.pending.delete(documentPath);
    this.localRevisions.delete(documentPath);
    this.writtenRevisions.delete(documentPath);
    this.adoptedRevisions.delete(documentPath);
    this.lastEdits.delete(documentPath);
    this.retries.delete(documentPath);
    const drain = this.drains.get(documentPath);
    if (drain) this.finish(documentPath, drain);
    this.openedEntries.delete(documentPath);
  }

  remapDocument(fromDocumentPath: string, toDocumentPath: string): void {
    this.refreshScope();
    const records = this.read();
    const revision = this.pending.get(fromDocumentPath) ?? records.get(fromDocumentPath);
    const edit = this.lastEdits.get(fromDocumentPath);
    this.dropDocumentState(fromDocumentPath);
    this.listed.delete(fromDocumentPath);
    records.delete(fromDocumentPath);
    if (edit !== undefined && !this.lastEdits.has(toDocumentPath))
      this.lastEdits.set(toDocumentPath, edit);
    if (revision !== undefined) {
      const targetRevision =
        this.pending.get(toDocumentPath) ?? records.get(toDocumentPath) ?? revision;
      this.pending.set(toDocumentPath, targetRevision);
      this.localRevisions.delete(toDocumentPath);
      this.writtenRevisions.delete(toDocumentPath);
      this.adoptedRevisions.delete(toDocumentPath);
      this.retries.delete(toDocumentPath);
      records.set(toDocumentPath, targetRevision);
    }
    this.write(records);
    this.host.changed();
    this.schedule(0);
  }

  releaseDocument(documentPath: string): void {
    this.refreshScope();
    this.dropDocumentState(documentPath);
    this.schedule(0);
  }

  draftChangedElsewhere({
    fromDocumentPath,
    toDocumentPath,
  }: Pick<PendingDraftChange, 'fromDocumentPath' | 'toDocumentPath'>): void {
    this.refreshScope();
    this.dropDocumentState(fromDocumentPath);
    const observed = this.listed.get(fromDocumentPath);
    if (observed !== undefined) {
      this.listed.delete(fromDocumentPath);
      if (toDocumentPath !== null && !this.listed.has(toDocumentPath))
        this.listed.set(toDocumentPath, observed);
      this.host.changed();
    }
    this.schedule(0);
  }

  forgetDocument(documentPath: string): void {
    this.refreshScope();
    this.dropDocumentState(documentPath);
    this.listed.delete(documentPath);
    const records = this.read();
    if (records.delete(documentPath)) this.write(records);
    this.host.changed();
  }

  wake(): void {
    if (this.disposed) return;
    this.retries.clear();
    this.schedule(0);
  }

  private schedule(delay = 100): void {
    if (this.disposed) return;
    const due = performance.now() + delay;
    if (this.timer !== undefined) {
      if (due >= this.timerDue) return;
      clearTimeout(this.timer);
    }
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, delay);
  }

  private acknowledge(
    documentPath: string,
    entry: ActivePoolEntry,
    revisions: Iterable<string>,
  ): void {
    const covered = new Set(revisions);
    for (const revision of this.loadedRevisions.get(entry) ?? []) covered.add(revision);
    const written = this.writtenRevisions.get(documentPath);
    if (written !== undefined) covered.add(written);
    this.loadedRevisions.delete(entry);
    this.writtenRevisions.delete(documentPath);
    const observed = this.listed.get(documentPath);
    if (observed === null || (observed !== undefined && covered.has(observed)))
      this.listed.delete(documentPath);
    this.pending.delete(documentPath);
    this.localRevisions.delete(documentPath);
    this.adoptedRevisions.delete(documentPath);
    this.lastEdits.delete(documentPath);
    const records = this.readUnlessRefused();
    const stored = records?.get(documentPath);
    if (records === null) {
      this.queueSavedMarkers(documentPath, covered);
    } else if (stored !== undefined && covered.has(stored)) {
      records.delete(documentPath);
      if (!this.writeCleanup(records)) this.queueSavedMarkers(documentPath, covered);
    }
    this.retries.delete(documentPath);
    this.host.changed();
  }

  private retryLater(documentPath: string): void {
    const delay = Math.min((this.retries.get(documentPath)?.delay ?? 500) * 2, 30_000);
    this.retries.set(documentPath, { after: Date.now() + delay, delay });
  }

  private finish(documentPath: string, drain: Drain, outcome: DrainOutcome = 'expired'): void {
    this.drains.delete(documentPath);
    if (outcome !== 'expired' || this.host.isMounted(documentPath))
      this.openedEntries.delete(documentPath);
    if (this.host.entry(documentPath) !== drain.entry || this.host.isMounted(documentPath)) return;
    this.host.suspend(drain.entry);
    if (
      (outcome === 'saved' && drain.opened) ||
      (outcome === 'not-loaded' && !this.host.isShown(documentPath))
    ) {
      this.host.release(drain.entry);
    }
  }

  private tick(): void {
    if (this.disposed) return;
    this.refreshScope();
    const stored = this.readUnlessRefused();
    if (stored !== null) this.observeRecord(stored, [...this.listed.keys()]);
    const records = stored ?? new Map<string, string>();
    for (const [documentPath, revision] of records) {
      if (this.pending.has(documentPath)) continue;
      this.pending.set(documentPath, revision);
      this.adoptedRevisions.set(documentPath, revision);
    }
    for (let [documentPath, revision] of this.pending) {
      let entry = this.host.entry(documentPath);
      let drain = this.drains.get(documentPath);
      if (drain && entry !== drain.entry) {
        this.drains.delete(documentPath);
        drain = undefined;
      }
      if (
        this.localRevisions.get(documentPath) === revision &&
        revisionAge(revision, Date.now()) >= PENDING_LEASE_MS / 2
      ) {
        revision = this.mark(documentPath);
      }
      const loaded = entry === undefined ? undefined : this.loadedRevisions.get(entry);
      const loading = entry === undefined ? undefined : this.loadingRevisions.get(entry);
      if (!drain && this.adoptedRevisions.get(documentPath) === revision) {
        const current =
          stored === null && (loaded?.has(revision) || loading?.has(revision))
            ? revision
            : records.get(documentPath);
        if (current === undefined) {
          this.pending.delete(documentPath);
          this.adoptedRevisions.delete(documentPath);
          continue;
        }
        if (current !== revision) {
          revision = current;
          this.pending.set(documentPath, revision);
          this.adoptedRevisions.set(documentPath, revision);
        }
        if (revisionAge(revision, Date.now()) < PENDING_LEASE_MS) continue;
      }
      if (this.host.blocked(documentPath, entry)) continue;
      if (
        !drain &&
        (this.localRevisions.get(documentPath) === revision || loaded?.has(revision)) &&
        entry?.persistence?.synced &&
        entry.provider.isSynced &&
        entry.provider.unsyncedChanges === 0
      ) {
        this.acknowledge(documentPath, entry, [revision]);
        continue;
      }
      if (!drain) {
        if (stored === null && this.adoptedRevisions.get(documentPath) === revision) continue;
        if (
          entry &&
          this.host.isMounted(documentPath) &&
          this.localRevisions.get(documentPath) === revision
        )
          continue;
        if ((this.retries.get(documentPath)?.after ?? 0) > Date.now()) continue;
        const absent = entry === undefined;
        for (const [name, openedEntry] of this.openedEntries) {
          if (this.host.entry(name) !== openedEntry) this.openedEntries.delete(name);
        }
        if (this.drains.size > 0) continue;
        entry ??= this.host.open(documentPath) ?? undefined;
        if (!entry) continue;
        if (absent) this.openedEntries.set(documentPath, entry);
        const opened = this.openedEntries.get(documentPath) === entry;
        drain = {
          entry,
          revision,
          opened,
          startedAt: Date.now(),
          handshakeSent: false,
          hydrated: false,
          loading: false,
        };
        this.drains.set(documentPath, drain);
        this.host.connect(entry);
      }
      if (!entry) continue;
      if (entry.persistence?.synced && !drain.loading && !drain.hydrated) {
        drain.loading = true;
        const loadingDrain = drain;
        const inFlight = this.loadingRevisions.get(entry) ?? new Set<string>();
        inFlight.add(loadingDrain.revision);
        this.loadingRevisions.set(entry, inFlight);
        void entry.persistence.flushFullState().then(
          (flushed) => {
            loadingDrain.loading = false;
            inFlight.delete(loadingDrain.revision);
            if (flushed === 'stored-only') {
              this.retryLater(documentPath);
              if (this.drains.get(documentPath) === loadingDrain)
                this.finish(documentPath, loadingDrain, 'not-loaded');
              this.schedule();
              return;
            }
            loadingDrain.hydrated = true;
            const revisions = this.loadedRevisions.get(loadingDrain.entry) ?? new Set<string>();
            revisions.add(loadingDrain.revision);
            this.loadedRevisions.set(loadingDrain.entry, revisions);
            this.schedule();
          },
          (error: unknown) => {
            loadingDrain.loading = false;
            inFlight.delete(loadingDrain.revision);
            console.warn('[pending-document-sync] loading persisted edits failed', error);
          },
        );
      }
      if (
        drain.hydrated &&
        entry.persistence?.synced &&
        entry.provider.isAuthenticated &&
        entry.provider.configuration.websocketProvider.status === WebSocketStatus.Connected
      ) {
        if (!drain.handshakeSent && entry.provider.unsyncedChanges === 0) {
          drain.handshakeSent = true;
          entry.provider.forceSync();
        } else if (
          drain.handshakeSent &&
          entry.provider.isSynced &&
          entry.provider.unsyncedChanges === 0
        ) {
          this.acknowledge(documentPath, entry, [revision, drain.revision]);
          this.finish(documentPath, drain, 'saved');
          continue;
        }
      }
      if (Date.now() - drain.startedAt >= DRAIN_TIMEOUT_MS) {
        this.retryLater(documentPath);
        this.finish(documentPath, drain);
      }
    }
    if (stored !== null) {
      this.retireRemovedFromRecord(stored);
      this.unreadablePassMs = PASS_MS;
    }
    const unreadable = this.unreadableIn(stored).join('\n');
    if (this.removalsUnreported || unreadable !== this.reportedUnreadable) {
      this.removalsUnreported = false;
      this.reportedUnreadable = unreadable;
      this.host.changed();
    }
    if (this.pending.size > 0) {
      this.schedule(PASS_MS);
    } else if (this.listed.size > 0 || (stored === null && this.savedMarkers.size > 0)) {
      this.schedule(this.unreadablePassMs);
      this.unreadablePassMs = Math.min(this.unreadablePassMs * 2, UNREADABLE_PASS_MAX_MS);
    } else if (this.savedMarkers.size > 0) {
      this.schedule(Math.max(this.cleanupDue - performance.now(), PASS_MS));
    }
  }

  dispose(): void {
    this.releaseLeases();
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    globalThis.removeEventListener?.('online', this.onOnline);
    globalThis.removeEventListener?.('pagehide', this.onPageHide);
    this.stopWatchingRecord?.();
    this.drains.clear();
    this.openedEntries.clear();
  }
}
