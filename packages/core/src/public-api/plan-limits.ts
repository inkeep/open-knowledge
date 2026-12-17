import {
  BRAIN_MEASURE_IDS,
  type MeasureId,
  WORKSPACE_MEASURE_IDS,
  type WorkspaceMeasureId,
  type WorkspaceRefusedMeasureId,
} from './usage-measures.ts';

export const PLAN_LIMIT = {
  documentStorage: 'documentStorage',
  assetStorage: 'assetStorage',
  brainCount: 'brainCount',
} as const satisfies { readonly [Id in WorkspaceMeasureId]: Id };

export const WORKSPACE_REFUSED_MEASURE_IDS: readonly WorkspaceRefusedMeasureId[] =
  WORKSPACE_MEASURE_IDS.filter(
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
