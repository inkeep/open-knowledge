import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import type { FileRestoreRefusal } from '@/lib/file-restore-refusal';

export type FileRestoreOutcome =
  | { readonly kind: 'restored' | 'unchanged' }
  | {
      readonly kind: 'refused';
      readonly refusal: FileRestoreRefusal;
      readonly assetId: string;
      readonly etag: string;
    };

export interface FileRestoreTarget {
  readonly assetId: string;
  readonly entry: AssetVersion;
  readonly ifMatch: string;
}

export interface FileRestoreAnswer {
  readonly outcome: FileRestoreOutcome;
  readonly relists: boolean;
}

export type FileRestoreState =
  | { readonly kind: 'idle'; readonly shown: FileRestoreOutcome | null }
  | {
      readonly kind: 'confirming';
      readonly target: FileRestoreTarget;
      readonly shown: FileRestoreOutcome | null;
    }
  | { readonly kind: 'restoring'; readonly target: FileRestoreTarget }
  | {
      readonly kind: 'closing-cancelled';
      readonly target: FileRestoreTarget;
      readonly shown: FileRestoreOutcome | null;
    }
  | {
      readonly kind: 'closing-answered';
      readonly target: FileRestoreTarget;
      readonly answer: FileRestoreAnswer;
    }
  | {
      readonly kind: 'returning-focus';
      readonly version: string;
      readonly shown: FileRestoreOutcome | null;
    };

export type FileRestoreEvent =
  | { readonly kind: 'opened'; readonly target: FileRestoreTarget }
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'answered'; readonly answer: FileRestoreAnswer }
  | { readonly kind: 'dialog-closed'; readonly relistAnswered: boolean }
  | { readonly kind: 'focus-returned' }
  | { readonly kind: 'version-selected' };

export const NO_FILE_RESTORE: FileRestoreState = { kind: 'idle', shown: null };

function opened(state: FileRestoreState, target: FileRestoreTarget): FileRestoreState {
  switch (state.kind) {
    case 'idle':
    case 'closing-cancelled':
    case 'returning-focus':
      return { kind: 'confirming', target, shown: state.shown };
    case 'closing-answered':
      return { kind: 'confirming', target, shown: state.answer.outcome };
    case 'confirming':
    case 'restoring':
      return state;
  }
}

function dialogClosed(state: FileRestoreState, relistAnswered: boolean): FileRestoreState {
  switch (state.kind) {
    case 'closing-cancelled':
      return { kind: 'idle', shown: state.shown };
    case 'closing-answered': {
      const { answer } = state;
      return answer.relists && !relistAnswered
        ? { kind: 'returning-focus', version: state.target.entry.version, shown: answer.outcome }
        : { kind: 'idle', shown: answer.outcome };
    }
    case 'idle':
    case 'confirming':
    case 'restoring':
    case 'returning-focus':
      return state;
  }
}

function versionSelected(state: FileRestoreState): FileRestoreState {
  switch (state.kind) {
    case 'idle':
    case 'confirming':
    case 'closing-cancelled':
    case 'returning-focus':
      return state.shown === null ? state : { ...state, shown: null };
    case 'restoring':
    case 'closing-answered':
      return state;
  }
}

export function transitionFileRestore(
  state: FileRestoreState,
  event: FileRestoreEvent,
): FileRestoreState {
  switch (event.kind) {
    case 'opened':
      return opened(state, event.target);
    case 'confirmed':
      return state.kind === 'confirming' ? { kind: 'restoring', target: state.target } : state;
    case 'cancelled':
      return state.kind === 'confirming'
        ? { kind: 'closing-cancelled', target: state.target, shown: state.shown }
        : state;
    case 'answered':
      return state.kind === 'restoring'
        ? { kind: 'closing-answered', target: state.target, answer: event.answer }
        : state;
    case 'dialog-closed':
      return dialogClosed(state, event.relistAnswered);
    case 'focus-returned':
      return state.kind === 'returning-focus' ? { kind: 'idle', shown: state.shown } : state;
    case 'version-selected':
      return versionSelected(state);
  }
}

export function restoreDialogOpen(state: FileRestoreState): boolean {
  return state.kind === 'confirming' || state.kind === 'restoring';
}

export function closingRestoreTarget(state: FileRestoreState): FileRestoreTarget | null {
  return state.kind === 'closing-cancelled' || state.kind === 'closing-answered'
    ? state.target
    : null;
}

export function restoreCloseButtonShown(state: FileRestoreState): boolean {
  return state.kind === 'confirming' || state.kind === 'closing-cancelled';
}

export function restoreInProgressOrShown(state: FileRestoreState): boolean {
  return state.kind !== 'idle' || state.shown !== null;
}

export function shownRestoreOutcome(state: FileRestoreState): FileRestoreOutcome | null {
  switch (state.kind) {
    case 'idle':
    case 'confirming':
    case 'closing-cancelled':
    case 'returning-focus':
      return state.shown;
    case 'restoring':
    case 'closing-answered':
      return null;
  }
}
