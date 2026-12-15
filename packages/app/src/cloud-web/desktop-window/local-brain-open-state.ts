import type {
  BrainOpenAnswer,
  BrainOpenFailure,
  ImportProgress,
} from '@inkeep/openknowledge-core/shell-bridge';

export type LocalBrainOpenState =
  | { readonly kind: 'opening'; readonly retryingAfter: BrainOpenFailure | null }
  | { readonly kind: 'importing'; readonly progress: ImportProgress }
  | { readonly kind: 'ready'; readonly server: string }
  | { readonly kind: 'failed'; readonly failure: BrainOpenFailure };

export type LocalBrainOpenEvent =
  | { readonly kind: 'progress'; readonly progress: ImportProgress }
  | { readonly kind: 'answered'; readonly answer: BrainOpenAnswer }
  | { readonly kind: 'retried' };

export const LOCAL_BRAIN_OPENING: LocalBrainOpenState = { kind: 'opening', retryingAfter: null };

function answered(state: LocalBrainOpenState, answer: BrainOpenAnswer): LocalBrainOpenState {
  switch (answer.kind) {
    case 'ready':
      return { kind: 'ready', server: answer.origin };
    case 'failed':
      return { kind: 'failed', failure: answer.failure };
    case 'stopped-waiting':
      return state;
  }
}

export function transitionLocalBrainOpen(
  state: LocalBrainOpenState,
  event: LocalBrainOpenEvent,
): LocalBrainOpenState {
  switch (event.kind) {
    case 'progress':
      return state.kind === 'opening' || state.kind === 'importing'
        ? { kind: 'importing', progress: event.progress }
        : state;
    case 'answered':
      return answered(state, event.answer);
    case 'retried':
      return {
        kind: 'opening',
        retryingAfter: state.kind === 'failed' ? state.failure : null,
      };
  }
}
