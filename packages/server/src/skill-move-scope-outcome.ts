import type {
  SkillMoveStateCode,
  SkillRetentionLedgerCode,
  SkillSourceStateCode,
} from '@inkeep/openknowledge-core';
import { getLogger } from './logger.ts';
import { getMeter } from './telemetry.ts';

interface SkillMoveScopeOutcomeContext {
  readonly requestId?: string;
  readonly status?: number;
  readonly instance?: string;
  readonly droppedLocationCount?: number;
  readonly logLevel?: 'debug' | 'warn' | 'error';
  readonly message?: string;
}

export type SkillMoveScopeOutcomeRecorder = (
  moveState: SkillMoveStateCode | 'success',
  sourceState?: SkillSourceStateCode,
  retentionLedger?: SkillRetentionLedgerCode,
  context?: SkillMoveScopeOutcomeContext,
) => void;

function telemetrySpelling(code: string): string {
  return code.replaceAll('_', '-');
}

export function createSkillMoveScopeOutcomeRecorder(): SkillMoveScopeOutcomeRecorder {
  let counter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;
  const outcomeCounter = () => {
    counter ||= getMeter().createCounter('ok.skill_move_scope.outcome', {
      description:
        'Count of cross-scope skill-move handler invocations by terminal outcome, one per invocation. Bounded labels: move_state ∈ SKILL_MOVE_STATE_CODES, spelled with hyphens as before the API spelled them in snake_case, plus `success`; source_state ∈ SKILL_SOURCE_STATE_CODES plus `none`; retention_ledger ∈ SKILL_RETENTION_LEDGER_CODES, spelled with hyphens, plus `none`. Skill names, filesystem paths, droppedLocations, problem detail text, error messages and request IDs are never labels. Transport-level and schema-level rejections happen outside the handler and stay covered by ok.api.error.',
    });
    return counter;
  };
  return (code, sourceState, ledgerCode, context) => {
    const moveState = telemetrySpelling(code);
    const retentionLedger = ledgerCode === undefined ? undefined : telemetrySpelling(ledgerCode);
    outcomeCounter().add(1, {
      move_state: moveState,
      source_state: sourceState ?? 'none',
      retention_ledger: retentionLedger ?? 'none',
    });
    getLogger('skill-move-scope')[
      context?.logLevel ?? ((context?.status ?? 200) >= 500 ? 'error' : 'warn')
    ](
      {
        event: 'skill-move-scope.outcome',
        ...(context?.instance !== undefined ? { instance: context.instance } : {}),
        ...(context?.requestId !== undefined ? { requestId: context.requestId } : {}),
        handler: 'skill-move-scope',
        ...(context?.status !== undefined ? { status: context.status } : {}),
        moveState,
        sourceState: sourceState ?? null,
        retentionLedger: retentionLedger ?? null,
        droppedLocationCount: context?.droppedLocationCount ?? 0,
      },
      context?.message ?? 'cross-scope skill move did not complete',
    );
  };
}
