import {
  BRAIN_MEASURE_IDS,
  MEASURE_IDS,
  type MeasureId,
  type WorkspaceRefusedMeasureId,
} from './usage-measures.ts';

export const PLAN_LIMIT = {
  documentStorage: 'documentStorage',
  assetStorage: 'assetStorage',
  brainCount: 'brainCount',
} as const satisfies { readonly [Id in MeasureId]: Id };

export const WORKSPACE_REFUSED_MEASURE_IDS: readonly WorkspaceRefusedMeasureId[] =
  MEASURE_IDS.filter(
    (id): id is WorkspaceRefusedMeasureId =>
      !(BRAIN_MEASURE_IDS as readonly MeasureId[]).includes(id),
  );

export interface PlanLimitUse {
  readonly used: number;
  readonly maximum: number | null;
}

export function planLimitReached(use: PlanLimitUse | undefined): boolean {
  return use !== undefined && use.maximum !== null && use.used >= use.maximum;
}
