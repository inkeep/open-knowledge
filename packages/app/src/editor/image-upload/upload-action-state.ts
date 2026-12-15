export type UploadActionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'uploading'; readonly attempt: number }
  | { readonly kind: 'waiting'; readonly attempt: number }
  | { readonly kind: 'failed'; readonly message: string };

export type UploadOutcomeEvent =
  | { readonly kind: 'waiting'; readonly attempt: number; readonly waiting: boolean }
  | { readonly kind: 'succeeded'; readonly attempt: number }
  | { readonly kind: 'failed'; readonly attempt: number; readonly message: string }
  | { readonly kind: 'left-page'; readonly attempt: number; readonly message: string }
  | { readonly kind: 'stopped'; readonly attempt: number };

export type UploadActionEvent =
  | { readonly kind: 'picked'; readonly attempt: number }
  | UploadOutcomeEvent
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'abandoned' };

export const UPLOAD_ACTION_IDLE: UploadActionState = { kind: 'idle' };

type BusyUploadAction = Extract<UploadActionState, { readonly kind: 'uploading' | 'waiting' }>;

function busyAttempt(state: UploadActionState): BusyUploadAction | undefined {
  return state.kind === 'uploading' || state.kind === 'waiting' ? state : undefined;
}

export function isUploadActionBusy(state: UploadActionState): boolean {
  return busyAttempt(state) !== undefined;
}

function afterOutcome(busy: BusyUploadAction, event: UploadOutcomeEvent): UploadActionState {
  switch (event.kind) {
    case 'waiting':
      return { kind: event.waiting ? 'waiting' : 'uploading', attempt: busy.attempt };
    case 'failed':
      return { kind: 'failed', message: event.message };
    case 'succeeded':
    case 'left-page':
    case 'stopped':
      return UPLOAD_ACTION_IDLE;
    default:
      return event satisfies never;
  }
}

export function transitionUploadAction(
  state: UploadActionState,
  event: UploadActionEvent,
): UploadActionState {
  switch (event.kind) {
    case 'picked':
      return { kind: 'uploading', attempt: event.attempt };
    case 'refused':
      return { kind: 'failed', message: event.message };
    case 'dismissed':
      return state.kind === 'failed' ? UPLOAD_ACTION_IDLE : state;
    case 'abandoned':
      return UPLOAD_ACTION_IDLE;
    case 'waiting':
    case 'succeeded':
    case 'failed':
    case 'left-page':
    case 'stopped': {
      const busy = busyAttempt(state);
      return busy?.attempt === event.attempt ? afterOutcome(busy, event) : state;
    }
    default:
      return event satisfies never;
  }
}
