import {
  getLogger,
  getMeter,
  onTelemetryShutdown,
} from '@inkeep/openknowledge-server/storage-runtime';
import { dbErrorFields } from '../db/error-fields.ts';
import type { BrainDb } from '../db/open.ts';

const log = getLogger('sqlite-storage:storage-growth');

const GAUGE_NAME = 'ok.cloud.history_storage_bytes';

const DEFAULT_REFRESH_INTERVAL_MS = 300_000;

type HistoryStorageRelation = 'log' | 'keyframe' | 'mirror' | 'capture';

export interface BrainHistoryStorage {
  readonly brainId: string;
  readonly logBytes: number;
  readonly keyframeBytes: number;
  readonly mirrorBytes: number;
  readonly captureBytes: number;
}

interface RelationBytes {
  logBytes: number;
  keyframeBytes: number;
  mirrorBytes: number;
  captureBytes: number;
}

interface RelationBytesRow {
  readonly brain_id: string;
  readonly bytes: number;
}

export async function measureHistoryStorageBytes(db: BrainDb): Promise<BrainHistoryStorage[]> {
  const logRows = await db.query<RelationBytesRow>(`
    SELECT brain_id, COALESCE(SUM(total_bytes), 0) AS bytes
    FROM doc_updates
    GROUP BY brain_id
  `);
  const keyframeRows = await db.query<RelationBytesRow>(`
    SELECT d.brain_id AS brain_id, COALESCE(SUM(k.total_bytes), 0) AS bytes
    FROM doc_keyframes k
    JOIN docs d ON d.doc_id = k.doc_id
    GROUP BY d.brain_id
  `);
  const mirrorRows = await db.query<RelationBytesRow>(`
    SELECT d.brain_id AS brain_id, COALESCE(SUM(m.total_bytes), 0) AS bytes
    FROM doc_md_heads m
    JOIN docs d ON d.doc_id = m.doc_id
    GROUP BY d.brain_id
  `);
  const captureRows = await db.query<RelationBytesRow>(`
    SELECT brain_id, COALESCE(SUM(total_bytes), 0) AS bytes
    FROM skill_baselines
    GROUP BY brain_id
  `);

  const byWorkspace = new Map<string, RelationBytes>();
  const entry = (brainId: string): RelationBytes => {
    let e = byWorkspace.get(brainId);
    if (!e) {
      e = { logBytes: 0, keyframeBytes: 0, mirrorBytes: 0, captureBytes: 0 };
      byWorkspace.set(brainId, e);
    }
    return e;
  };
  for (const row of logRows.rows) {
    entry(row.brain_id).logBytes = row.bytes;
  }
  for (const row of keyframeRows.rows) {
    entry(row.brain_id).keyframeBytes = row.bytes;
  }
  for (const row of mirrorRows.rows) {
    entry(row.brain_id).mirrorBytes = row.bytes;
  }
  for (const row of captureRows.rows) {
    entry(row.brain_id).captureBytes = row.bytes;
  }
  return [...byWorkspace].map(([brainId, bytes]) => ({ brainId, ...bytes }));
}

export interface HistoryStorageObservation {
  readonly value: number;
  readonly attributes: {
    readonly relation: HistoryStorageRelation;
    readonly brain_id: string;
  };
}

export function historyStorageObservations(
  rows: readonly BrainHistoryStorage[],
): HistoryStorageObservation[] {
  const observations: HistoryStorageObservation[] = [];
  for (const row of rows) {
    observations.push({
      value: row.logBytes,
      attributes: { relation: 'log', brain_id: row.brainId },
    });
    observations.push({
      value: row.keyframeBytes,
      attributes: { relation: 'keyframe', brain_id: row.brainId },
    });
    observations.push({
      value: row.mirrorBytes,
      attributes: { relation: 'mirror', brain_id: row.brainId },
    });
    observations.push({
      value: row.captureBytes,
      attributes: { relation: 'capture', brain_id: row.brainId },
    });
  }
  return observations;
}

type WorkspaceObservableGauge = ReturnType<ReturnType<typeof getMeter>['createObservableGauge']>;

let cachedGauge: WorkspaceObservableGauge | null = null;
let cachedSample: readonly BrainHistoryStorage[] = [];
let sampledAt = Number.NEGATIVE_INFINITY;
let pendingRefresh: Promise<readonly BrainHistoryStorage[]> | null = null;

onTelemetryShutdown(() => {
  cachedGauge = null;
  cachedSample = [];
  sampledAt = Number.NEGATIVE_INFINITY;
});

export function historyStorageSample(): readonly BrainHistoryStorage[] {
  return cachedSample;
}

export async function refreshHistoryStorageSample(
  db: BrainDb,
): Promise<readonly BrainHistoryStorage[]> {
  sampledAt = performance.now();
  try {
    cachedSample = await measureHistoryStorageBytes(db);
  } catch (err) {
    log.warn(
      { err: dbErrorFields(err) },
      'cloud storage measurement failed; the gauge keeps its previous sample',
    );
  }
  return cachedSample;
}

export function registerHistoryStorageGauge(
  db: BrainDb,
  refreshIntervalMs: number = DEFAULT_REFRESH_INTERVAL_MS,
): void {
  if (cachedGauge) return;
  const gauge = getMeter().createObservableGauge(GAUGE_NAME, {
    description:
      'The total byte count of payloads per workspace, summed across updates, keyframes, and markdown heads. Excludes page overhead, free pages, and the write-ahead log. Values are not comparable with the compressed physical sizes reported by pg_column_size before the SQLite migration. Each scrape reports the last completed measurement and, when that is older than the refresh interval, starts the next one in the background, so nothing is measured unless a metric reader collects. The relation label is log, keyframe, or mirror. The brain_id label is the tenant UUID.',
    unit: 'By',
  });
  gauge.addCallback((result) => {
    for (const obs of historyStorageObservations(cachedSample)) {
      result.observe(obs.value, obs.attributes);
    }
    if (pendingRefresh === null && performance.now() - sampledAt >= refreshIntervalMs) {
      pendingRefresh = refreshHistoryStorageSample(db).finally(() => {
        pendingRefresh = null;
      });
    }
  });
  cachedGauge = gauge;
}

export function __resetHistoryStorageGaugeForTests(): void {
  cachedGauge = null;
  cachedSample = [];
  sampledAt = Number.NEGATIVE_INFINITY;
  pendingRefresh = null;
}
