import type {
  CloudConvertPlanLimit,
  CloudConvertProblem,
  CloudConvertStage,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { ConvertExportSummary } from '../../../shared/convert-host-protocol.ts';

export const CONVERT_RUNNING_STAGES = [
  'preparing',
  'creating',
  'uploading',
  'checking',
  'connecting',
] as const satisfies readonly CloudConvertStage[];

export type ConvertRunningStage = (typeof CONVERT_RUNNING_STAGES)[number];

export type ConvertLocalHold = 'serving' | 'stopped' | 'moving' | 'moved';

export type ConvertCloudHold = 'none' | 'importing' | 'sealing' | 'sealed';

export interface ConvertHolds {
  readonly local: ConvertLocalHold;
  readonly cloud: ConvertCloudHold;
}

type SealedHolds = ConvertHolds & { readonly cloud: 'sealed' };

export interface ConvertOutcome {
  readonly problem: CloudConvertProblem;
  readonly message: string;
  readonly planLimit: CloudConvertPlanLimit | null;
}

type MovedHolds = SealedHolds & { readonly local: 'moved' };

export type ConvertCleanupResult =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'failed'; readonly outcome: ConvertOutcome };

export type ConvertAttemptState =
  | {
      readonly kind: 'running';
      readonly stage: ConvertRunningStage;
      readonly stop: 'none' | 'requested';
      readonly holds: ConvertHolds;
    }
  | {
      readonly kind: 'cleaning-up';
      readonly stage: ConvertRunningStage;
      readonly ending: ConvertCleanupResult;
      readonly holds: ConvertHolds;
    }
  | {
      readonly kind: 'ready';
      readonly holds: ConvertHolds & { readonly local: 'moved' } & SealedHolds;
    }
  | { readonly kind: 'stopped'; readonly holds: ConvertHolds }
  | { readonly kind: 'failed'; readonly outcome: ConvertOutcome; readonly holds: ConvertHolds }
  | {
      readonly kind: 'needs-attention';
      readonly outcome: ConvertOutcome;
      readonly handoff: { readonly kind: 'none' };
      readonly holds: SealedHolds;
    }
  | {
      readonly kind: 'needs-attention';
      readonly outcome: ConvertOutcome;
      readonly handoff: { readonly kind: 'kept'; readonly exported: ConvertExportSummary };
      readonly holds: MovedHolds;
    };

export type ConvertAttemptEvent =
  | { readonly kind: 'stage-reached'; readonly stage: ConvertRunningStage }
  | { readonly kind: 'stop-requested' }
  | { readonly kind: 'local-stopped' }
  | { readonly kind: 'local-marked-moving' }
  | { readonly kind: 'local-moved' }
  | { readonly kind: 'local-restored' }
  | { readonly kind: 'import-begun' }
  | { readonly kind: 'seal-started' }
  | { readonly kind: 'seal-refused' }
  | { readonly kind: 'sealed' }
  | { readonly kind: 'import-aborted' }
  | { readonly kind: 'handed-off' }
  | {
      readonly kind: 'went-wrong';
      readonly outcome: ConvertOutcome;
      readonly stopped: boolean;
      readonly handoff: ConvertExportSummary | null;
    }
  | { readonly kind: 'cleaned-up' }
  | { readonly kind: 'resumed' }
  | { readonly kind: 'handoff-released' };

export function startConvertAttempt(local: ConvertLocalHold): ConvertAttemptState {
  return { kind: 'running', stage: 'preparing', stop: 'none', holds: { local, cloud: 'none' } };
}

export function inheritedLocalHold(previous: ConvertAttemptState | null): ConvertLocalHold {
  if (previous === null) return 'serving';
  const { local } = previous.holds;
  return local === 'stopped' || local === 'moving' ? 'stopped' : 'serving';
}

export function isConvertAttemptActive(state: ConvertAttemptState): boolean {
  return state.kind === 'running' || state.kind === 'cleaning-up';
}

export function convertStage(state: ConvertAttemptState): CloudConvertStage {
  return state.kind === 'running' || state.kind === 'cleaning-up' ? state.stage : state.kind;
}

export function convertStopAllowed(state: ConvertAttemptState): boolean {
  return (
    state.kind === 'running' && (state.holds.cloud === 'none' || state.holds.cloud === 'importing')
  );
}

export function convertStopRequested(state: ConvertAttemptState): boolean {
  return state.kind === 'running' && state.stop === 'requested';
}

export function convertOutcome(state: ConvertAttemptState): ConvertOutcome | null {
  return state.kind === 'failed' || state.kind === 'needs-attention' ? state.outcome : null;
}

export function keptHandoff(state: ConvertAttemptState): ConvertExportSummary | null {
  return state.kind === 'needs-attention' && state.handoff.kind === 'kept'
    ? state.handoff.exported
    : null;
}

export function describeConvertAttempt(state: ConvertAttemptState): string {
  return isConvertAttemptActive(state) ? `${state.kind}:${convertStage(state)}` : state.kind;
}

function withHolds(state: ConvertAttemptState, holds: ConvertHolds): ConvertAttemptState {
  return state.kind === 'running' || state.kind === 'cleaning-up' ? { ...state, holds } : state;
}

function moveLocal(
  state: ConvertAttemptState,
  from: ConvertLocalHold,
  to: ConvertLocalHold,
): ConvertAttemptState {
  return state.holds.local === from ? withHolds(state, { ...state.holds, local: to }) : state;
}

function moveCloud(
  state: ConvertAttemptState,
  from: ConvertCloudHold,
  to: ConvertCloudHold,
): ConvertAttemptState {
  return state.holds.cloud === from ? withHolds(state, { ...state.holds, cloud: to }) : state;
}

function isSealed(holds: ConvertHolds): holds is SealedHolds {
  return holds.cloud === 'sealed';
}

export function transitionConvertAttempt(
  state: ConvertAttemptState,
  event: ConvertAttemptEvent,
): ConvertAttemptState {
  switch (event.kind) {
    case 'stage-reached':
      return state.kind === 'running' &&
        CONVERT_RUNNING_STAGES.indexOf(event.stage) > CONVERT_RUNNING_STAGES.indexOf(state.stage)
        ? { ...state, stage: event.stage }
        : state;
    case 'stop-requested':
      return state.kind === 'running' && state.stop === 'none' && convertStopAllowed(state)
        ? { ...state, stop: 'requested' }
        : state;
    case 'local-stopped':
      return moveLocal(state, 'serving', 'stopped');
    case 'local-marked-moving':
      return moveLocal(state, 'stopped', 'moving');
    case 'local-restored':
      return moveLocal(state, 'moving', 'stopped');
    case 'local-moved':
      return state.kind === 'running' && isSealed(state.holds)
        ? moveLocal(state, 'moving', 'moved')
        : state;
    case 'import-begun':
      return moveCloud(state, 'none', 'importing');
    case 'seal-started':
      return moveCloud(state, 'importing', 'sealing');
    case 'seal-refused':
      return moveCloud(state, 'sealing', 'importing');
    case 'sealed':
      return moveCloud(state, 'sealing', 'sealed');
    case 'import-aborted':
      return moveCloud(state, 'importing', 'none');
    case 'handed-off':
      return state.kind === 'running' &&
        state.stage === 'connecting' &&
        state.holds.local === 'moved' &&
        state.holds.cloud === 'sealed'
        ? { kind: 'ready', holds: { local: 'moved', cloud: 'sealed' } }
        : state;
    case 'went-wrong': {
      if (state.kind !== 'running') return state;
      const { holds } = state;
      if (isSealed(holds))
        return event.handoff !== null && holds.local === 'moved'
          ? {
              kind: 'needs-attention',
              outcome: event.outcome,
              handoff: { kind: 'kept', exported: event.handoff },
              holds: { local: 'moved', cloud: 'sealed' },
            }
          : { kind: 'needs-attention', outcome: event.outcome, handoff: { kind: 'none' }, holds };
      return {
        kind: 'cleaning-up',
        stage: state.stage,
        ending:
          event.stopped || state.stop === 'requested'
            ? { kind: 'stopped' }
            : { kind: 'failed', outcome: event.outcome },
        holds,
      };
    }
    case 'cleaned-up':
      if (state.kind !== 'cleaning-up') return state;
      return state.ending.kind === 'stopped'
        ? { kind: 'stopped', holds: state.holds }
        : { kind: 'failed', outcome: state.ending.outcome, holds: state.holds };
    case 'resumed':
      return state.kind === 'needs-attention' && state.handoff.kind === 'kept'
        ? { kind: 'running', stage: 'connecting', stop: 'none', holds: state.holds }
        : state;
    case 'handoff-released':
      return state.kind === 'needs-attention' && state.handoff.kind === 'kept'
        ? {
            kind: 'needs-attention',
            outcome: state.outcome,
            handoff: { kind: 'none' },
            holds: state.holds,
          }
        : state;
  }
}
