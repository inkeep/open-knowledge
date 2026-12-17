import {
  CAPACITY_THRESHOLDS,
  DO_SQLITE_LIMIT_BYTES,
  thresholdOf,
} from '../constants/brain-capacity.ts';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '../constants/upload.ts';
import type { USAGE_STATUSES, USAGE_UNITS } from '../public-api-values.ts';

export type UsageUnit = (typeof USAGE_UNITS)[number];

export interface MeasureLimit {
  readonly limit: number;
  readonly nearFrom: number;
}

type UsageMeasure = {
  readonly description: string;
  readonly unit: UsageUnit;
  readonly scopes: readonly ['workspace'] | readonly ['workspace', 'brain'] | readonly ['brain'];
  readonly brainLimit?: MeasureLimit;
};

export const PLAN_LIMIT_NEAR_FRACTION = 0.9;

export const USAGE_MEASURES = {
  documentStorage: {
    description:
      'Bytes of saved Markdown and other editable text, excluding deleted files. Shown as Documents. On a brain it is part of `databaseStorage`; its plan limit is on the workspace.',
    unit: 'bytes',
    scopes: ['workspace', 'brain'],
  },
  assetStorage: {
    description:
      'Bytes of the current versions of stored images, videos, PDFs and other assets, excluding deleted files. Shown as Assets. On a brain it is part of `retainedAssetStorage`; its plan limit is on the workspace.',
    unit: 'bytes',
    scopes: ['workspace', 'brain'],
  },
  brainCount: {
    description: 'Number of brains in the workspace, excluding deleted ones.',
    unit: 'count',
    scopes: ['workspace'],
  },
  databaseStorage: {
    description:
      "Bytes of the brain's whole database: `documentStorage`, `historyStorage`, `trashStorage` and other data such as comments, indexes and editor state, so those parts add up to less. The brain refuses writes from `limit` until it drops a little below.",
    unit: 'bytes',
    scopes: ['brain'],
    brainLimit: {
      limit: thresholdOf(DO_SQLITE_LIMIT_BYTES, CAPACITY_THRESHOLDS.exhausted),
      nearFrom: thresholdOf(DO_SQLITE_LIMIT_BYTES, CAPACITY_THRESHOLDS.critical),
    },
  },
  retainedAssetStorage: {
    description:
      'Bytes of every asset the brain keeps: `assetStorage` plus earlier versions and deleted assets not yet erased. The brain refuses an upload that would go past `limit`, counting uploads in progress, which `used` leaves out.',
    unit: 'bytes',
    scopes: ['brain'],
    brainLimit: {
      limit: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes,
      nearFrom: thresholdOf(
        CLOUD_BRAIN_STORAGE_QUOTA.limitBytes,
        CLOUD_BRAIN_STORAGE_QUOTA.warnRatio,
      ),
    },
  },
  historyStorage: {
    description:
      'Bytes of edit history kept for documents that are not in the trash. Part of `databaseStorage`, whose limit applies to the total.',
    unit: 'bytes',
    scopes: ['brain'],
  },
  trashStorage: {
    description:
      'Bytes of documents in the trash, with their edit history: the space emptying the trash frees. Part of `databaseStorage`, whose limit applies to the total.',
    unit: 'bytes',
    scopes: ['brain'],
  },
} as const satisfies Record<string, UsageMeasure>;

type UsageMeasures = typeof USAGE_MEASURES;

export type MeasureId = keyof UsageMeasures;

export type WorkspaceMeasureId = {
  [Id in MeasureId]: 'workspace' extends UsageMeasures[Id]['scopes'][number] ? Id : never;
}[MeasureId];

export type BrainMeasureId = {
  [Id in MeasureId]: 'brain' extends UsageMeasures[Id]['scopes'][number] ? Id : never;
}[MeasureId];

export type WorkspaceRefusedMeasureId = Exclude<WorkspaceMeasureId, BrainMeasureId>;

export type PlanStorageMeasureId = {
  [Id in WorkspaceMeasureId]: UsageMeasures[Id]['unit'] extends 'bytes' ? Id : never;
}[WorkspaceMeasureId];

export const MEASURE_IDS: readonly MeasureId[] = Object.freeze(
  Object.keys(USAGE_MEASURES) as MeasureId[],
);

export const WORKSPACE_MEASURE_IDS: readonly WorkspaceMeasureId[] = Object.freeze(
  MEASURE_IDS.filter((id): id is WorkspaceMeasureId =>
    USAGE_MEASURES[id].scopes.some((scope) => scope === 'workspace'),
  ),
);

export const BRAIN_MEASURE_IDS: readonly BrainMeasureId[] = Object.freeze(
  MEASURE_IDS.filter((id): id is BrainMeasureId =>
    USAGE_MEASURES[id].scopes.some((scope) => scope === 'brain'),
  ),
);

export const PLAN_STORAGE_MEASURE_IDS: readonly PlanStorageMeasureId[] = Object.freeze(
  WORKSPACE_MEASURE_IDS.filter(
    (id): id is PlanStorageMeasureId => USAGE_MEASURES[id].unit === 'bytes',
  ),
);

export function brainLimitOf(id: BrainMeasureId): MeasureLimit | null {
  const measure: UsageMeasure = USAGE_MEASURES[id];
  return measure.brainLimit ?? null;
}

export function planLimitNearFrom(limit: number): number {
  return thresholdOf(limit, PLAN_LIMIT_NEAR_FRACTION);
}

export function planLimitOf(limit: number | null): MeasureLimit | null {
  return limit === null ? null : { limit, nearFrom: planLimitNearFrom(limit) };
}

export type UsageStatus = (typeof USAGE_STATUSES)[number];

export function usageStatusOf(used: number, limit: MeasureLimit | null): UsageStatus {
  if (limit === null) return 'within';
  if (used > limit.limit) return 'over';
  return used >= limit.nearFrom ? 'near' : 'within';
}

export type MeasureRecord<Id extends MeasureId, Value> = { readonly [Key in Id]: Value };

export function mapMeasures<Id extends MeasureId, Value>(
  ids: readonly Id[],
  value: (id: Id) => Value,
): MeasureRecord<Id, Value> {
  return Object.fromEntries(ids.map((id) => [id, value(id)])) as MeasureRecord<Id, Value>;
}
