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
  entry: (docName: string) => ActivePoolEntry | undefined;
  open: (docName: string) => ActivePoolEntry | null;
  isMounted: (docName: string) => boolean;
  isShown: (docName: string) => boolean;
  blocked: (docName: string, entry?: ActivePoolEntry) => boolean;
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
      Object.entries(parsed).flatMap(([docName, revisions]) =>
        Array.isArray(revisions)
          ? [
              [
                docName,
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
  docNames: readonly string[],
): boolean {
  const records = readPendingRecord(record);
  for (const docName of docNames) records.set(docName, markRevision(0));
  return writePendingRecord(record, records);
}

export function movePendingDocumentRecord(
  record: StoredItem | undefined,
  fromDocName: string,
  toDocName: string,
): boolean {
  const records = readPendingRecord(record);
  const revision = records.get(fromDocName);
  if (revision === undefined) return true;
  records.delete(fromDocName);
  records.set(toDocName, records.get(toDocName) ?? revision);
  return writePendingRecord(record, records);
}

export function dropPendingDocumentRecord(
  record: StoredItem | undefined,
  docName: string,
): boolean {
  const records = readPendingRecord(record);
  if (!records.delete(docName)) return true;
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
      for (const [docName, drain] of this.drains) this.finish(docName, drain);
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
    for (const [docName, revisions] of parseSavedMarkers(slot?.savedMarkers))
      this.savedMarkers.set(docName, revisions);
  }

  private readUnlessRefused(): Map<string, string> | null {
    const stored = parsePendingRecord(() => this.host.slot()?.record.readOrThrow());
    if (stored !== null && this.savedMarkers.size > 0) this.clearSavedMarkers(stored);
    return stored;
  }

  private clearSavedMarkers(stored: Map<string, string>): void {
    const before = this.savedMarkers.size;
    const owed: string[] = [];
    for (const [docName, revisions] of this.savedMarkers) {
      const revision = stored.get(docName);
      if (revision === undefined || !revisions.has(revision)) {
        this.savedMarkers.delete(docName);
        continue;
      }
      stored.delete(docName);
      owed.push(docName);
    }
    if (owed.length > 0 && performance.now() >= this.cleanupDue && this.writeCleanup(stored))
      for (const docName of owed) this.savedMarkers.delete(docName);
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

  private queueSavedMarkers(docName: string, revisions: ReadonlySet<string>): void {
    const queued = this.savedMarkers.get(docName) ?? new Set<string>();
    for (const revision of revisions) queued.add(revision);
    this.savedMarkers.set(docName, queued);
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
            [...this.savedMarkers].map(([docName, revisions]) => [docName, [...revisions]]),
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
      this.lastEdits.set(entry.docName, { at: Date.now(), origin: editOriginLabel(origin) });
      this.mark(entry.docName);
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

  private mark(docName: string): string {
    const stored = this.readUnlessRefused();
    if (stored !== null) this.observeRecord(stored, [docName]);
    const revision = markRevision(Date.now());
    this.pending.set(docName, revision);
    this.localRevisions.set(docName, revision);
    this.adoptedRevisions.delete(docName);
    const records = stored ?? new Map<string, string>();
    records.set(docName, revision);
    if (this.write(records)) this.writtenRevisions.set(docName, revision);
    this.host.changed();
    return revision;
  }

  private releaseLeases(): void {
    this.refreshScope();
    if (this.localRevisions.size === 0) return;
    const records = this.read();
    for (const docName of this.localRevisions.keys()) {
      const revision = markRevision(0);
      this.pending.set(docName, revision);
      this.localRevisions.set(docName, revision);
      records.set(docName, revision);
    }
    if (!this.write(records)) return;
    for (const [docName, revision] of this.localRevisions)
      this.writtenRevisions.set(docName, revision);
  }

  hasWaitingDocuments(): boolean {
    return this.waitingDocNames().length > 0;
  }

  reservePendingDrain(): boolean {
    this.tick();
    return this.drains.size > 0;
  }

  pendingDocNames(): string[] {
    this.refreshScope();
    return [...new Set([...this.pending.keys(), ...this.read().keys()])];
  }

  waitingDocNames(): string[] {
    this.refreshScope();
    const stored = this.readUnlessRefused();
    if (stored === null) {
      for (const docName of this.pending.keys())
        if (!this.listed.has(docName)) this.listed.set(docName, null);
    } else {
      this.retireRemovedFromRecord(stored);
      this.observeRecord(stored, [...this.pending.keys(), ...stored.keys()]);
      if (this.removalsUnreported) this.schedule(0);
    }
    return [...new Set([...this.pending.keys(), ...this.listed.keys()])];
  }

  unreadableDocNames(): string[] {
    this.refreshScope();
    return this.unreadableIn(this.readUnlessRefused());
  }

  private unreadableIn(stored: ReadonlyMap<string, string> | null): string[] {
    if (stored !== null) return [];
    return [...this.listed.keys()].filter((docName) => !this.pending.has(docName));
  }

  private observeRecord(stored: ReadonlyMap<string, string>, docNames: Iterable<string>): void {
    for (const docName of docNames) {
      const revision = stored.get(docName);
      if (revision === undefined) this.listed.set(docName, null);
      else if (revision !== this.localRevisions.get(docName)) this.listed.set(docName, revision);
      else if (!this.listed.has(docName)) this.listed.set(docName, null);
    }
  }

  private retireRemovedFromRecord(stored: ReadonlyMap<string, string>): void {
    for (const docName of this.listed.keys()) {
      if (this.pending.has(docName) || stored.has(docName)) continue;
      this.listed.delete(docName);
      this.removalsUnreported = true;
    }
  }

  diagnostic(docName: string): PendingDocumentDiagnostic | null {
    this.refreshScope();
    const stored = this.readUnlessRefused();
    const waiting =
      this.pending.has(docName) || (stored === null ? this.listed : stored).has(docName);
    if (!waiting) return null;
    const now = Date.now();
    const edit = this.lastEdits.get(docName);
    return {
      storedLease: stored === null ? 'unreadable' : storedLease(stored.get(docName), now),
      editedHere: edit === undefined ? null : { agoMs: now - edit.at, origin: edit.origin },
    };
  }

  isDraining(docName: string): boolean {
    return this.drains.has(docName);
  }

  private dropDocumentState(docName: string): void {
    const entry = this.host.entry(docName);
    if (entry !== undefined) this.loadedRevisions.delete(entry);
    this.pending.delete(docName);
    this.localRevisions.delete(docName);
    this.writtenRevisions.delete(docName);
    this.adoptedRevisions.delete(docName);
    this.lastEdits.delete(docName);
    this.retries.delete(docName);
    const drain = this.drains.get(docName);
    if (drain) this.finish(docName, drain);
    this.openedEntries.delete(docName);
  }

  remapDocument(fromDocName: string, toDocName: string): void {
    this.refreshScope();
    const records = this.read();
    const revision = this.pending.get(fromDocName) ?? records.get(fromDocName);
    const edit = this.lastEdits.get(fromDocName);
    this.dropDocumentState(fromDocName);
    this.listed.delete(fromDocName);
    records.delete(fromDocName);
    if (edit !== undefined && !this.lastEdits.has(toDocName)) this.lastEdits.set(toDocName, edit);
    if (revision !== undefined) {
      const targetRevision = this.pending.get(toDocName) ?? records.get(toDocName) ?? revision;
      this.pending.set(toDocName, targetRevision);
      this.localRevisions.delete(toDocName);
      this.writtenRevisions.delete(toDocName);
      this.adoptedRevisions.delete(toDocName);
      this.retries.delete(toDocName);
      records.set(toDocName, targetRevision);
    }
    this.write(records);
    this.host.changed();
    this.schedule(0);
  }

  releaseDocument(docName: string): void {
    this.refreshScope();
    this.dropDocumentState(docName);
    this.schedule(0);
  }

  draftChangedElsewhere({
    fromDocName,
    toDocName,
  }: Pick<PendingDraftChange, 'fromDocName' | 'toDocName'>): void {
    this.refreshScope();
    this.dropDocumentState(fromDocName);
    const observed = this.listed.get(fromDocName);
    if (observed !== undefined) {
      this.listed.delete(fromDocName);
      if (toDocName !== null && !this.listed.has(toDocName)) this.listed.set(toDocName, observed);
      this.host.changed();
    }
    this.schedule(0);
  }

  forgetDocument(docName: string): void {
    this.refreshScope();
    this.dropDocumentState(docName);
    this.listed.delete(docName);
    const records = this.read();
    if (records.delete(docName)) this.write(records);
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

  private acknowledge(docName: string, entry: ActivePoolEntry, revisions: Iterable<string>): void {
    const covered = new Set(revisions);
    for (const revision of this.loadedRevisions.get(entry) ?? []) covered.add(revision);
    const written = this.writtenRevisions.get(docName);
    if (written !== undefined) covered.add(written);
    this.loadedRevisions.delete(entry);
    this.writtenRevisions.delete(docName);
    const observed = this.listed.get(docName);
    if (observed === null || (observed !== undefined && covered.has(observed)))
      this.listed.delete(docName);
    this.pending.delete(docName);
    this.localRevisions.delete(docName);
    this.adoptedRevisions.delete(docName);
    this.lastEdits.delete(docName);
    const records = this.readUnlessRefused();
    const stored = records?.get(docName);
    if (records === null) {
      this.queueSavedMarkers(docName, covered);
    } else if (stored !== undefined && covered.has(stored)) {
      records.delete(docName);
      if (!this.writeCleanup(records)) this.queueSavedMarkers(docName, covered);
    }
    this.retries.delete(docName);
    this.host.changed();
  }

  private retryLater(docName: string): void {
    const delay = Math.min((this.retries.get(docName)?.delay ?? 500) * 2, 30_000);
    this.retries.set(docName, { after: Date.now() + delay, delay });
  }

  private finish(docName: string, drain: Drain, outcome: DrainOutcome = 'expired'): void {
    this.drains.delete(docName);
    if (outcome !== 'expired' || this.host.isMounted(docName)) this.openedEntries.delete(docName);
    if (this.host.entry(docName) !== drain.entry || this.host.isMounted(docName)) return;
    this.host.suspend(drain.entry);
    if (
      (outcome === 'saved' && drain.opened) ||
      (outcome === 'not-loaded' && !this.host.isShown(docName))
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
    for (const [docName, revision] of records) {
      if (this.pending.has(docName)) continue;
      this.pending.set(docName, revision);
      this.adoptedRevisions.set(docName, revision);
    }
    for (let [docName, revision] of this.pending) {
      let entry = this.host.entry(docName);
      let drain = this.drains.get(docName);
      if (drain && entry !== drain.entry) {
        this.drains.delete(docName);
        drain = undefined;
      }
      if (
        this.localRevisions.get(docName) === revision &&
        revisionAge(revision, Date.now()) >= PENDING_LEASE_MS / 2
      ) {
        revision = this.mark(docName);
      }
      const loaded = entry === undefined ? undefined : this.loadedRevisions.get(entry);
      const loading = entry === undefined ? undefined : this.loadingRevisions.get(entry);
      if (!drain && this.adoptedRevisions.get(docName) === revision) {
        const current =
          stored === null && (loaded?.has(revision) || loading?.has(revision))
            ? revision
            : records.get(docName);
        if (current === undefined) {
          this.pending.delete(docName);
          this.adoptedRevisions.delete(docName);
          continue;
        }
        if (current !== revision) {
          revision = current;
          this.pending.set(docName, revision);
          this.adoptedRevisions.set(docName, revision);
        }
        if (revisionAge(revision, Date.now()) < PENDING_LEASE_MS) continue;
      }
      if (this.host.blocked(docName, entry)) continue;
      if (
        !drain &&
        (this.localRevisions.get(docName) === revision || loaded?.has(revision)) &&
        entry?.persistence?.synced &&
        entry.provider.isSynced &&
        entry.provider.unsyncedChanges === 0
      ) {
        this.acknowledge(docName, entry, [revision]);
        continue;
      }
      if (!drain) {
        if (stored === null && this.adoptedRevisions.get(docName) === revision) continue;
        if (entry && this.host.isMounted(docName) && this.localRevisions.get(docName) === revision)
          continue;
        if ((this.retries.get(docName)?.after ?? 0) > Date.now()) continue;
        const absent = entry === undefined;
        for (const [name, openedEntry] of this.openedEntries) {
          if (this.host.entry(name) !== openedEntry) this.openedEntries.delete(name);
        }
        if (this.drains.size > 0) continue;
        entry ??= this.host.open(docName) ?? undefined;
        if (!entry) continue;
        if (absent) this.openedEntries.set(docName, entry);
        const opened = this.openedEntries.get(docName) === entry;
        drain = {
          entry,
          revision,
          opened,
          startedAt: Date.now(),
          handshakeSent: false,
          hydrated: false,
          loading: false,
        };
        this.drains.set(docName, drain);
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
              this.retryLater(docName);
              if (this.drains.get(docName) === loadingDrain)
                this.finish(docName, loadingDrain, 'not-loaded');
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
          this.acknowledge(docName, entry, [revision, drain.revision]);
          this.finish(docName, drain, 'saved');
          continue;
        }
      }
      if (Date.now() - drain.startedAt >= DRAIN_TIMEOUT_MS) {
        this.retryLater(docName);
        this.finish(docName, drain);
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
