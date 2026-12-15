import type { USAGE_UNITS } from '../public-api-values.ts';

export type UsageUnit = (typeof USAGE_UNITS)[number];

type UsageMeasure = {
  readonly description: string;
  readonly unit: UsageUnit;
  readonly scopes: readonly ['workspace'] | readonly ['workspace', 'brain'];
};

export const USAGE_MEASURES = {
  documentStorage: {
    description:
      'Bytes of saved Markdown and other editable text, excluding deleted files. Shown as Documents.',
    unit: 'bytes',
    scopes: ['workspace', 'brain'],
  },
  assetStorage: {
    description:
      'Bytes of stored images, videos, PDFs and other assets, excluding deleted files. Shown as Assets.',
    unit: 'bytes',
    scopes: ['workspace', 'brain'],
  },
  brainCount: {
    description: 'Number of brains in the workspace, excluding deleted ones.',
    unit: 'count',
    scopes: ['workspace'],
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

export type WorkspaceRefusedMeasureId = Exclude<MeasureId, BrainMeasureId>;

export type StorageMeasureId = {
  [Id in MeasureId]: UsageMeasures[Id]['unit'] extends 'bytes' ? Id : never;
}[MeasureId];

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

export const STORAGE_MEASURE_IDS: readonly StorageMeasureId[] = Object.freeze(
  MEASURE_IDS.filter((id): id is StorageMeasureId => USAGE_MEASURES[id].unit === 'bytes'),
);

export type MeasureRecord<Id extends MeasureId, Value> = { readonly [Key in Id]: Value };

export function mapMeasures<Id extends MeasureId, Value>(
  ids: readonly Id[],
  value: (id: Id) => Value,
): MeasureRecord<Id, Value> {
  return Object.fromEntries(ids.map((id) => [id, value(id)])) as MeasureRecord<Id, Value>;
}
