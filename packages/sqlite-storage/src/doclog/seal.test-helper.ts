import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  type DocMutationAttribution,
  setRuntimeLoggerFactory,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import { onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import type { BrainDb, WriteAudit } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { linkCatalogObserver } from '../link-tables/observer.ts';
import { type CommandFingerprint, UpdateAppender } from '../persistence/append.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { appendLogUpdate } from './append.ts';
import { type ArchiveSealRun, sealArchive } from './archive-seal.ts';
import { DEFAULT_SEAL_THRESHOLDS } from './archive-settings.ts';
import { readDueLogs } from './pending.ts';
import { applySealThresholds } from './seal-thresholds.ts';

export interface SealFixture {
  readonly db: NodeBrainDb;
  readonly brainId: string;
  readonly registry: SqliteDocRegistry;
  readonly appender: UpdateAppender;
  readonly archive: MemoryArchive;
  eventsNamed(event: string): Record<string, unknown>[];
  errorsNamed(event: string): Record<string, unknown>[];
  close(): void;
}

export interface SealDoc {
  readonly docId: DocId;
  readonly epoch: string;
  readonly source: Y.Doc;
  readonly updates: Uint8Array[];
}

export interface EditAttribution {
  readonly actor?: string;
  readonly session?: string;
  readonly onBehalfOf?: string | null;
  readonly summary?: string;
  readonly command?: CommandFingerprint;
  readonly at?: number;
  readonly writer?: WriterActor;
}

export interface SealFixtureOptions {
  readonly now?: () => number;
  readonly deletedDocCleanup?: true;
  readonly trashLifetimeMs?: number;
  readonly writeAudit?: WriteAudit;
  readonly file?: string;
  readonly brainId?: string;
  readonly recordsAssetVersions?: true;
}

export async function openSealFixture(options: SealFixtureOptions = {}): Promise<SealFixture> {
  const db = openNodeSqliteDb(options.file ?? ':memory:', {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.writeAudit === undefined ? {} : { writeAudit: options.writeAudit }),
  });
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => applySealThresholds(tx, DEFAULT_SEAL_THRESHOLDS));
  const brainId = options.brainId ?? randomUUID();
  const registry = await createSqliteDocRegistry({
    db,
    brainId,
    observer: linkCatalogObserver(() => db.now()),
    ...(options.deletedDocCleanup === undefined ? {} : { deletedDocCleanup: true }),
    ...(options.trashLifetimeMs === undefined ? {} : { trashLifetimeMs: options.trashLifetimeMs }),
    ...(options.recordsAssetVersions === undefined ? {} : { recordsAssetVersions: true }),
  });
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  const events: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];
  const record = (data: unknown) => {
    if (typeof data === 'object' && data !== null) events.push(data as Record<string, unknown>);
  };
  const recordError = (data: unknown) => {
    record(data);
    if (typeof data === 'object' && data !== null) errors.push(data as Record<string, unknown>);
  };
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: recordError,
    warn: record,
    info: record,
    debug: record,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  return {
    db,
    brainId,
    registry,
    appender,
    archive: new MemoryArchive(),
    eventsNamed: (event) => events.filter((data) => data.event === event),
    errorsNamed: (event) => errors.filter((data) => data.event === event),
    close() {
      appender.destroy();
      db.close();
    },
  };
}

export async function createSealDoc(
  fixture: SealFixture,
  name: DocumentPath,
  createdBy?: DocMutationAttribution,
): Promise<SealDoc> {
  const created = await fixture.registry.create(name, createdBy);
  if (!created.ok) throw new Error(`create ${name} failed: ${created.reason}`);
  const epoch = fixture.registry.lookupForLoad(name)?.epoch;
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  return { docId: created.id, epoch, source: new Y.Doc(), updates: [] };
}

export async function appendEdit(
  fixture: SealFixture,
  doc: SealDoc,
  edit: (source: Y.Doc) => void,
  attribution: EditAttribution = {},
): Promise<Uint8Array> {
  const before = Y.encodeStateVector(doc.source);
  edit(doc.source);
  const bytes = Y.encodeStateAsUpdate(doc.source, before);
  doc.updates.push(bytes);
  await fixture.appender.append(
    {
      epoch: doc.epoch,
      bytes,
      metadata: {
        actor: attribution.actor ?? 'agent-seal',
        session: attribution.session ?? 'session-seal',
        onBehalfOf: attribution.onBehalfOf ?? null,
        workspace: fixture.brainId,
        doc: doc.docId,
        timestamp: attribution.at ?? doc.updates.length,
        summary: attribution.summary,
        ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
      },
      command: attribution.command,
    },
    'fail-fast',
  );
  return bytes;
}

export async function appendText(
  fixture: SealFixture,
  doc: SealDoc,
  texts: readonly string[],
): Promise<void> {
  for (const text of texts) {
    await appendEdit(fixture, doc, (source) => {
      const target = source.getText('source');
      target.insert(target.length, text);
    });
  }
}

export async function appendOpaqueRows(
  fixture: SealFixture,
  doc: SealDoc,
  sizes: readonly number[],
): Promise<void> {
  await fixture.db.transaction((tx) => {
    for (const size of sizes)
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: new Uint8Array(size),
        principal: 'person-seal',
        session: 'session-seal',
        brainId: fixture.brainId,
        actorTimestamp: 1,
        summary: null,
      });
  });
}

interface SealActivity {
  readonly dueDocs: number;
  readonly logRows: number;
  readonly headRows: number;
  readonly archivedThrough: number;
  readonly attempts: number;
  readonly objects: number;
  readonly timelines: number;
  readonly retries: number;
}

export function sealActivity(db: Pick<BrainDb, 'transaction'>, now: number) {
  return db.transaction((tx): SealActivity => {
    const count = (sql: string) => Number(tx.query<{ n: number }>(sql).rows[0]?.n ?? 0);
    return {
      dueDocs: readDueLogs(tx, now, 1000).length,
      logRows: count('SELECT COUNT(*) AS n FROM doc_updates'),
      headRows: count('SELECT COALESCE(SUM(head_seq), 0) AS n FROM doc_log_state'),
      archivedThrough: count('SELECT COALESCE(MAX(archived_through), 0) AS n FROM doc_log_state'),
      attempts: count('SELECT COUNT(*) AS n FROM doc_seal_attempts'),
      objects: count('SELECT COUNT(*) AS n FROM doc_archive_objects'),
      timelines: count('SELECT COUNT(*) AS n FROM archive_timelines'),
      retries: count(
        'SELECT COUNT(*) AS n FROM doc_log_state WHERE seal_retry_at IS NOT NULL OR prune_retry_at IS NOT NULL',
      ),
    };
  });
}

export async function sealCommitted(
  fixture: SealFixture,
  doc: Pick<SealDoc, 'docId' | 'epoch'>,
  at: number,
): Promise<Extract<ArchiveSealRun, { outcome: 'committed' }>> {
  const run = await sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => at,
  });
  if (run.outcome !== 'committed') throw new Error(`expected a committed seal, got ${run.outcome}`);
  return run;
}
