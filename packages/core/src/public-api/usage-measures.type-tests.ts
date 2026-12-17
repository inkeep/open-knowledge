import { expectTypeOf } from 'vitest';
import type { BrainUsage, MeasureUsage, WorkspaceUsage } from './usage.ts';
import type {
  BrainMeasureId,
  MeasureId,
  PlanStorageMeasureId,
  WorkspaceMeasureId,
  WorkspaceRefusedMeasureId,
} from './usage-measures.ts';

expectTypeOf<WorkspaceMeasureId>().toEqualTypeOf<
  'documentStorage' | 'assetStorage' | 'brainCount'
>();
expectTypeOf<BrainMeasureId>().toEqualTypeOf<
  | 'documentStorage'
  | 'assetStorage'
  | 'databaseStorage'
  | 'retainedAssetStorage'
  | 'historyStorage'
  | 'trashStorage'
>();
expectTypeOf<MeasureId>().toEqualTypeOf<WorkspaceMeasureId | BrainMeasureId>();
expectTypeOf<PlanStorageMeasureId>().toEqualTypeOf<'documentStorage' | 'assetStorage'>();
expectTypeOf<WorkspaceRefusedMeasureId>().toEqualTypeOf<'brainCount'>();

const measured: MeasureUsage = { unit: 'bytes', used: 0, limit: null, status: 'within' };

const _workspaceUsage: WorkspaceUsage = {
  documentStorage: measured,
  assetStorage: measured,
  brainCount: { ...measured, unit: 'count' },
};
void _workspaceUsage;

// @ts-expect-error -- workspace usage carries every workspace measure.
const _workspaceUsageWithoutBrains: WorkspaceUsage = {
  documentStorage: measured,
  assetStorage: measured,
};
void _workspaceUsageWithoutBrains;

// @ts-expect-error -- brain usage carries every measure kept per brain.
const _brainUsageWithoutAssets: BrainUsage = { documentStorage: measured };
void _brainUsageWithoutAssets;

declare const listedUsage: WorkspaceUsage;
// @ts-expect-error -- a key outside the measures definition is unknown, never a measure's usage.
void listedUsage.documentStorag.used;

// @ts-expect-error -- workspace usage never carries a brain-only measure.
void listedUsage.databaseStorage.used;
