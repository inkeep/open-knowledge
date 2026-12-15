import type { CloudFolderSafetyHold } from '@inkeep/openknowledge-core/desktop-bridge';

export type SafetyPanelDialog = 'branches' | 'review';

type HoldKind = CloudFolderSafetyHold['kind'];

export type ReviewOpening =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly hold: HoldKind }
  | { readonly kind: 'chunk-failed'; readonly hold: HoldKind };

export type ReviewLoad = 'idle' | 'loading' | 'chunk-failed';

export interface SafetyPanelState {
  readonly dialog: SafetyPanelDialog | null;
  readonly reviewOpening: ReviewOpening;
}

export type SafetyPanelEvent =
  | { readonly kind: 'dialog-chosen'; readonly dialog: Exclude<SafetyPanelDialog, 'review'> }
  | { readonly kind: 'dialog-closed' }
  | { readonly kind: 'review-chosen'; readonly hold: HoldKind }
  | { readonly kind: 'review-loaded' }
  | { readonly kind: 'review-chunk-failed' };

export const QUIET_SAFETY_PANEL: SafetyPanelState = {
  dialog: null,
  reviewOpening: { kind: 'idle' },
};

export function transitionSafetyPanel(
  state: SafetyPanelState,
  event: SafetyPanelEvent,
): SafetyPanelState {
  switch (event.kind) {
    case 'dialog-chosen':
      return { ...state, dialog: event.dialog };
    case 'dialog-closed':
      return state.dialog === null ? state : { ...state, dialog: null };
    case 'review-chosen':
      return state.reviewOpening.kind === 'loading'
        ? state
        : { ...state, reviewOpening: { kind: 'loading', hold: event.hold } };
    case 'review-loaded':
      return state.reviewOpening.kind === 'loading'
        ? { ...state, reviewOpening: { kind: 'idle' }, dialog: state.dialog ?? 'review' }
        : state;
    case 'review-chunk-failed':
      return state.reviewOpening.kind === 'loading'
        ? { ...state, reviewOpening: { kind: 'chunk-failed', hold: state.reviewOpening.hold } }
        : state;
    default:
      return event satisfies never;
  }
}

export function reviewLoadFor(opening: ReviewOpening, hold: HoldKind): ReviewLoad {
  if (opening.kind === 'idle' || opening.hold !== hold) return 'idle';
  return opening.kind === 'loading' ? 'loading' : 'chunk-failed';
}
