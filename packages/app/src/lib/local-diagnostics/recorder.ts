import type { CloudCollaborationConnectionDetail } from '@inkeep/openknowledge-core/cloud-request-headers';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { RESERVED_WORKSPACE_ALIASES } from '@inkeep/openknowledge-core/public-api-alias';
import type { SettingReading } from '@inkeep/openknowledge-core/settings';
import { getBrainScopeGeneration, registerBrainScopeReset } from '../brain-scope';
import { storedDatabaseName } from '../browser-storage/indexed-db';
import { pageExtensionOf } from '../listed-entry';
import { brainStorageScope, pageAccountForStorage } from '../storage-scope';
import { cloudRoute } from './cloud-route';
import {
  type AgentSendFacts,
  type CollaborationEvent,
  type DiagnosticDocumentId,
  type DiagnosticValue,
  type DocumentNames,
  decodePercentRuns,
  LOCAL_DIAGNOSTIC_EXPORT_FORMAT,
  type LocalDiagnosticEntry,
  operationalFields,
} from './diagnostic-entry';
import {
  appendToRecording,
  deleteRecording,
  deleteRecordingsNamed,
  pruneRecordingsNamed,
  type RecordingBounds,
  type RecordingFailure,
  type RecordingSummary,
  readNewest,
  readRecording,
  type SizedEntry,
  sizedEntry,
  summarizeRecording,
} from './recording-store';

export interface LocalDiagnosticRecording {
  summary(): Promise<RecordingSummary>;
  preview(limit: number): Promise<readonly LocalDiagnosticEntry[]>;
  export(): Promise<Blob>;
  clear(): Promise<void>;
}

export const LOCAL_DIAGNOSTIC_RECORDING_BASE = 'ok-local-diagnostics-v1';

export const LOCAL_DIAGNOSTIC_BOUNDS = {
  maxBytes: 10 * 1024 * 1024,
  maxAgeMs: 30 * 60 * 1000,
  highVolumeMaxAgeMs: 10 * 60 * 1000,
} as const satisfies RecordingBounds;

const FLUSH_DELAY_MS = 2000;
const FLUSH_AT_ENTRIES = 500;
const DOCUMENT_NAMES_KEPT = 5000;
const SHORTEST_REDACTED_NAME = 3;
const PAGE_END_DELETION_WAIT_MS = 2000;
const REMOTE_UPDATE_WINDOW_MS = 1000;

// precedent #project-scope-as-one-unit app-wide: whether this page records at all, set by its installer from the person's recording switch and null until that switch is first read.
let recording: boolean | null = null;
// precedent #project-scope-as-one-unit app-wide: set once this page's account session ends, so nothing more is recorded for that account until a reload.
let endedForPage = false;
// precedent #project-scope-as-one-unit app-wide: the store the pending entries belong to, captured when they were recorded so a project switch cannot move them.
let pendingName: string | null = null;
let pending: LocalDiagnosticEntry[] = [];
// precedent #project-scope-as-one-unit app-wide: the one timer that writes pending entries, whichever project they belong to.
let flushTimer: ReturnType<typeof setTimeout> | null = null;
// precedent #project-scope-as-one-unit app-wide: orders every write and deletion on this page, across projects.
let writes: Promise<void> = Promise.resolve();
// precedent #project-scope-as-one-unit app-wide: a failing store is reported once per page, not once per write.
let failureReported = false;
// precedent #project-scope-as-one-unit app-wide: batches handed to the write chain and not yet started, oldest first, across projects, trimmed from the oldest so a store that falls behind holds at most the recording's size in memory.
const queuedBatches: QueuedBatch[] = [];
let queuedBytes = 0;
// precedent #project-scope-as-one-unit app-wide: entries let go because the store fell behind, reported with the next batch that is written.
let droppedEntries = 0;
// precedent #project-scope-as-one-unit app-wide: facts about this page's start, written into each recording this page writes to.
let pageStart: readonly LocalDiagnosticEntry[] = [];
// precedent #project-scope-as-one-unit app-wide: the recordings that already hold this page's start facts.
const pageStartWritten = new Set<string>();
const clearListeners = new Set<() => void>();
const startListeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: when the recording was last deleted, on the performance timeline, so activity that began before then is not recorded after it.
let lastClearedAt = Number.NEGATIVE_INFINITY;
// precedent #project-scope-as-one-unit app-wide: the deletion one switch-off started, shared by the callers that react to that same switch-off.
const switchOffDeletions = new WeakMap<SettingReading<boolean>, Promise<void>>();
// precedent #project-scope-as-one-unit app-wide: set while the app writes a console line that already reaches the recording another way.
let consoleHeld = false;
// precedent #project-scope-as-one-unit app-wide: each document name this page has seen and its pseudonym, oldest first, kept across project switches so a name logged while a project closes is still withheld.
const documentIds = new Map<string, DiagnosticDocumentId>();
// precedent #project-scope-as-one-unit app-wide: every form of those names that the recording withholds, with the pseudonym that replaces it.
const withheldForms = new Map<string, DiagnosticDocumentId>();
// precedent #project-scope-as-one-unit app-wide: the pattern that matches every withheld form, rebuilt when the forms change.
let namePattern: RegExp | null = null;
const lineageIds = new Map<string, DiagnosticDocumentId>();
const remoteUpdates = new Map<string, { updates: number; bytes: number }>();
let remoteUpdateWindow: {
  readonly at: number;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

registerBrainScopeReset(() => {
  void flushPending();
  dropRemoteUpdates();
  forgetLineages();
});

function recordingScope(): ScopedStorageScope | undefined {
  const account = pageAccountForStorage();
  if (account === undefined) return undefined;
  if (typeof window !== 'undefined' && window.okDesktop !== undefined)
    return (
      brainStorageScope() ??
      (account.signedIn ? { per: 'account', account: account.account } : undefined)
    );
  if (!account.signedIn) return undefined;
  return brainStorageScope() ?? { per: 'account', account: account.account };
}

function recordingName(): string | null {
  const scope = recordingScope();
  if (scope === undefined) return null;
  return storedDatabaseName(LOCAL_DIAGNOSTIC_RECORDING_BASE, scope) ?? null;
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withDecoded(forms: readonly string[]): string[] {
  return [...new Set(forms.flatMap((form) => [form, decodePercentRuns(form)]))];
}

function shownPath(path: string): string {
  return path.slice(0, path.length - pageExtensionOf(path).length);
}

function nameForms(documentPath: string): string[] {
  if (documentPath === SYSTEM_DOC_NAME) return [];
  const shown = shownPath(documentPath);
  const base = shown.split('/').at(-1) ?? shown;
  return withDecoded([documentPath, shown, base]).filter(
    (form) => form.length >= SHORTEST_REDACTED_NAME,
  );
}

function claimForms(
  documentPath: string,
  id: DiagnosticDocumentId,
  only?: readonly string[],
): void {
  const ownNames = withDecoded([documentPath, shownPath(documentPath)]);
  for (const form of nameForms(documentPath)) {
    if (only !== undefined && !only.includes(form)) continue;
    if (ownNames.includes(form) || !withheldForms.has(form)) withheldForms.set(form, id);
  }
}

function forget(documentPath: string, id: DiagnosticDocumentId): void {
  documentIds.delete(documentPath);
  const orphaned = nameForms(documentPath).filter((form) => withheldForms.get(form) === id);
  for (const form of orphaned) withheldForms.delete(form);
  if (orphaned.length === 0) return;
  for (const [live, liveId] of documentIds) claimForms(live, liveId, orphaned);
}

function nameHash(documentPath: string): DiagnosticDocumentId {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < documentPath.length; index += 1) {
    const code = documentPath.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, '0');
  return `name-${hex(high)}${hex(low)}` as DiagnosticDocumentId;
}

function rememberName(documentPath: string): DiagnosticDocumentId {
  const id = lineageIds.get(documentPath) ?? nameHash(documentPath);
  documentIds.set(documentPath, id);
  claimForms(documentPath, id);
  for (const [oldest, oldestId] of documentIds) {
    if (documentIds.size <= DOCUMENT_NAMES_KEPT) break;
    forget(oldest, oldestId);
  }
  namePattern = null;
  return id;
}

function currentNamePattern(): RegExp | null {
  if (namePattern !== null || withheldForms.size === 0) return namePattern;
  const forms = [...withheldForms.keys()].sort((a, b) => b.length - a.length).map(escapeForPattern);
  namePattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${forms.join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
  return namePattern;
}

export const documentNames: DocumentNames = {
  id(documentPath) {
    const known = documentIds.get(documentPath);
    if (known === undefined) return rememberName(documentPath);
    documentIds.delete(documentPath);
    documentIds.set(documentPath, known);
    return known;
  },
  redact(text) {
    const pattern = currentNamePattern();
    return pattern === null
      ? text
      : text.replace(pattern, (form) => withheldForms.get(form) ?? '[document]');
  },
};

export function noteDocumentName(documentPath: string): void {
  documentNames.id(documentPath);
}

export function noteDocumentLineage(
  documentPath: string,
  lineageId: string,
  scopeGeneration: number,
): void {
  if (scopeGeneration !== getBrainScopeGeneration()) return;
  const id = lineageId as DiagnosticDocumentId;
  if (lineageIds.get(documentPath) === id && documentIds.get(documentPath) === id) return;
  lineageIds.delete(documentPath);
  lineageIds.set(documentPath, id);
  for (const [oldest] of lineageIds) {
    if (lineageIds.size <= DOCUMENT_NAMES_KEPT) break;
    lineageIds.delete(oldest);
  }
  const previous = documentIds.get(documentPath);
  if (previous !== undefined) forget(documentPath, previous);
  rememberName(documentPath);
}

function reportStoreFailure(error: unknown): void {
  if (failureReported) return;
  failureReported = true;
  console.warn('[local-diagnostics] the on-device recording could not be written', error);
}

function queueWrite(task: () => Promise<void>): Promise<void> {
  const run = writes.then(task);
  writes = run.catch(() => undefined);
  return run;
}

interface QueuedBatch {
  readonly entries: SizedEntry[];
}

function trimQueuedBatches(): void {
  for (const batch of queuedBatches) {
    if (queuedBytes <= LOCAL_DIAGNOSTIC_BOUNDS.maxBytes) return;
    while (queuedBytes > LOCAL_DIAGNOSTIC_BOUNDS.maxBytes) {
      const oldest = batch.entries.shift();
      if (oldest === undefined) break;
      queuedBytes -= oldest.bytes;
      droppedEntries += 1;
    }
  }
}

function flushPending(): Promise<void> {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  const name = pendingName;
  const entries = pending;
  pending = [];
  pendingName = null;
  if (name === null || entries.length === 0) return writes;
  const batch: QueuedBatch = { entries: entries.map(sizedEntry) };
  queuedBatches.push(batch);
  for (const { bytes } of batch.entries) queuedBytes += bytes;
  trimQueuedBatches();
  return queueWrite(async () => {
    queuedBatches.splice(queuedBatches.indexOf(batch), 1);
    for (const { bytes } of batch.entries) queuedBytes -= bytes;
    const written =
      droppedEntries === 0
        ? batch.entries
        : [sizedEntry(droppedNotice(droppedEntries)), ...batch.entries];
    droppedEntries = 0;
    if (written.length > 0)
      await appendToRecording(name, written, LOCAL_DIAGNOSTIC_BOUNDS, Date.now());
  }).catch(reportStoreFailure);
}

function droppedNotice(count: number): LocalDiagnosticEntry {
  return {
    at: Date.now(),
    kind: 'log',
    level: 'warn',
    message: `[local-diagnostics] ${count} entries were not recorded because the recording fell behind`,
  };
}

function dropPending(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  pending = [];
  pendingName = null;
  droppedEntries = 0;
  dropRemoteUpdates();
}

function markCleared(): void {
  lastClearedAt = performance.now();
  pageStart = [];
  for (const listener of clearListeners) listener();
}

export function onLocalDiagnosticsCleared(listener: () => void): () => void {
  clearListeners.add(listener);
  return () => clearListeners.delete(listener);
}

export function onLocalDiagnosticRecordingStarted(listener: () => void): () => void {
  startListeners.add(listener);
  return () => startListeners.delete(listener);
}

export function beganBeforeLastClear(startTime: number): boolean {
  return startTime < lastClearedAt;
}

export function isLocalDiagnosticRecording(): boolean {
  return recording === true && !endedForPage;
}

export function recordsConsole(): boolean {
  return isLocalDiagnosticRecording() && !consoleHeld;
}

export function withConsoleUnrecorded(write: () => void): void {
  const held = consoleHeld;
  consoleHeld = true;
  try {
    write();
  } finally {
    consoleHeld = held;
  }
}

function recordInto(entries: readonly LocalDiagnosticEntry[]): void {
  if (recording !== true || endedForPage) return;
  const name = recordingName();
  if (name === null) return;
  if (pendingName !== null && pendingName !== name) void flushPending();
  const start = pageStartWritten.has(name) ? [] : pageStart;
  pageStartWritten.add(name);
  if (start.length === 0 && entries.length === 0) return;
  pendingName = name;
  pending.push(...start, ...entries);
  if (pending.length >= FLUSH_AT_ENTRIES) void flushPending();
  else flushTimer ??= setTimeout(() => void flushPending(), FLUSH_DELAY_MS);
}

export function recordLocalDiagnostic(entry: LocalDiagnosticEntry): void {
  recordInto([entry]);
}

export function recordPageStart(entries: readonly LocalDiagnosticEntry[]): boolean {
  if (recording === false || endedForPage) return false;
  pageStart = entries;
  pageStartWritten.clear();
  recordInto([]);
  return true;
}

export function recordAgentSend(facts: AgentSendFacts): void {
  recordLocalDiagnostic({ at: Date.now(), kind: 'agent-send', ...facts });
}

export function recordDiagnosticMark(
  name: string,
  duration: number,
  props: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!isLocalDiagnosticRecording()) return;
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'mark',
    name,
    duration: Math.round(duration * 10) / 10,
    ...(props === undefined ? {} : { props: operationalFields(props, documentNames) }),
  });
}

function isContractCloseCode(code: number | undefined): code is number {
  return code !== undefined && Number.isInteger(code) && code >= 1000 && code <= 4999;
}

export function recordConnectionPhase(detail: CloudCollaborationConnectionDetail): void {
  if (!isLocalDiagnosticRecording()) return;
  const at = Date.now();
  if (detail.phase === 'open') {
    recordLocalDiagnostic({ at, kind: 'connection', phase: 'open', traceId: detail.traceId });
    return;
  }
  recordLocalDiagnostic({
    at,
    kind: 'connection',
    phase: 'close',
    traceId: detail.traceId,
    ...(isContractCloseCode(detail.code) ? { code: detail.code } : {}),
  });
}

export interface CollaborationEventFacts {
  readonly documentPath?: string;
  readonly detail?: Readonly<Record<string, DiagnosticValue>>;
}

export function recordCollaborationEvent(
  event: CollaborationEvent,
  facts: CollaborationEventFacts = {},
): void {
  if (!isLocalDiagnosticRecording()) return;
  const { documentPath, detail } = facts;
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'collaboration',
    event,
    ...(documentPath === undefined ? {} : { doc: documentNames.id(documentPath) }),
    ...(detail === undefined || Object.keys(detail).length === 0 ? {} : { detail }),
  });
}

function dropRemoteUpdates(): void {
  if (remoteUpdateWindow !== null) clearTimeout(remoteUpdateWindow.timer);
  remoteUpdateWindow = null;
  remoteUpdates.clear();
}

function forgetLineages(): void {
  const synced = [...lineageIds];
  lineageIds.clear();
  for (const [documentPath, id] of synced) {
    if (documentIds.get(documentPath) !== id) continue;
    forget(documentPath, id);
    rememberName(documentPath);
  }
}

function writeRemoteUpdates(): void {
  const open = remoteUpdateWindow;
  remoteUpdateWindow = null;
  if (open === null) return;
  clearTimeout(open.timer);
  for (const [documentPath, { updates, bytes }] of remoteUpdates)
    recordLocalDiagnostic({
      at: open.at,
      kind: 'remote-updates',
      doc: documentNames.id(documentPath),
      updates,
      bytes,
    });
  remoteUpdates.clear();
}

export function recordRemoteUpdate(
  documentPath: string,
  bytes: number,
  scopeGeneration: number,
): void {
  if (!isLocalDiagnosticRecording() || scopeGeneration !== getBrainScopeGeneration()) return;
  const sum = remoteUpdates.get(documentPath) ?? { updates: 0, bytes: 0 };
  sum.updates += 1;
  sum.bytes += bytes;
  remoteUpdates.set(documentPath, sum);
  remoteUpdateWindow ??= {
    at: Date.now(),
    timer: setTimeout(writeRemoteUpdates, REMOTE_UPDATE_WINDOW_MS),
  };
}

const reservedWorkspaceAliases = new Set(RESERVED_WORKSPACE_ALIASES);

export function recordPageRoute(pathname: string, screen: string | undefined): void {
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'page',
    route: cloudRoute(pathname, reservedWorkspaceAliases),
    ...(screen === undefined ? {} : { screen }),
  });
}

export function flushLocalDiagnostics(): Promise<void> {
  writeRemoteUpdates();
  return flushPending();
}

export function setLocalDiagnosticRecording(active: boolean | null): void {
  const started = active === true && recording !== true;
  recording = active;
  if (active === false) pageStart = [];
  if (started) for (const listener of startListeners) listener();
}

export function startLocalDiagnosticRecordingForPage(): void {
  endedForPage = false;
}

export function pruneLocalDiagnosticRecordings(): Promise<readonly RecordingFailure[]> {
  let failures: readonly RecordingFailure[] = [];
  return queueWrite(async () => {
    failures = await pruneRecordingsNamed(
      LOCAL_DIAGNOSTIC_RECORDING_BASE,
      LOCAL_DIAGNOSTIC_BOUNDS,
      Date.now(),
    );
  }).then(() => failures);
}

export function clearLocalDiagnosticRecordings(): Promise<void> {
  markCleared();
  dropPending();
  for (const batch of queuedBatches) batch.entries.splice(0);
  queuedBytes = 0;
  return queueWrite(() => deleteRecordingsNamed(LOCAL_DIAGNOSTIC_RECORDING_BASE));
}

export function deleteLocalDiagnosticRecordingsForSwitchOff(
  entry: SettingReading<boolean>,
): Promise<void> {
  const existing = switchOffDeletions.get(entry);
  if (existing) return existing;
  const deletion = clearLocalDiagnosticRecordings();
  switchOffDeletions.set(entry, deletion);
  return deletion;
}

export class LocalDiagnosticDeletionStalled extends Error {
  constructor(waitedMs: number) {
    super(`The on-device diagnostic recording was not deleted within ${waitedMs} ms`);
    this.name = 'LocalDiagnosticDeletionStalled';
  }
}

export function endLocalDiagnosticRecordingForPage(
  waitMs: number = PAGE_END_DELETION_WAIT_MS,
): Promise<void> {
  endedForPage = true;
  const deletion = clearLocalDiagnosticRecordings();
  const stalled = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => stalled.reject(new LocalDiagnosticDeletionStalled(waitMs)),
    waitMs,
  );
  return Promise.race([deletion, stalled.promise]).finally(() => clearTimeout(timer));
}

async function currentEntries(): Promise<LocalDiagnosticEntry[]> {
  writeRemoteUpdates();
  await flushPending();
  const name = recordingName();
  return name === null ? [] : readRecording(name, LOCAL_DIAGNOSTIC_BOUNDS, Date.now());
}

export const localDiagnosticRecording: LocalDiagnosticRecording = {
  async summary() {
    await flushPending();
    const name = recordingName();
    return name === null
      ? { entries: 0, bytes: 0, oldestAt: null }
      : summarizeRecording(name, LOCAL_DIAGNOSTIC_BOUNDS, Date.now());
  },
  async preview(limit) {
    if (limit <= 0) return [];
    await flushPending();
    const name = recordingName();
    return name === null ? [] : readNewest(name, LOCAL_DIAGNOSTIC_BOUNDS, Date.now(), limit);
  },
  async export() {
    const exportedAt = Date.now();
    const entries = await currentEntries();
    return new Blob(
      [
        JSON.stringify({
          format: LOCAL_DIAGNOSTIC_EXPORT_FORMAT,
          version: 1,
          exportedAt,
          bounds: LOCAL_DIAGNOSTIC_BOUNDS,
          entries,
        }),
      ],
      { type: 'application/json' },
    );
  },
  async clear() {
    markCleared();
    const name = recordingName();
    if (name === pendingName) dropPending();
    if (name !== null) await queueWrite(() => deleteRecording(name));
  },
};
