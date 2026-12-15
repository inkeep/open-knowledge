export interface ComposerSessionSelection {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export type ComposerSessionState =
  | { readonly kind: 'closed' }
  | {
      readonly kind: 'waiting';
      readonly on: 'document';
      readonly id: string;
      readonly selection: ComposerSessionSelection;
    }
  | {
      readonly kind: 'open';
      readonly id: string;
      readonly docId: string;
      readonly selection: ComposerSessionSelection;
    };

export type ComposerSessionStateKind = ComposerSessionState['kind'];

export type ComposerSessionEvent =
  | {
      readonly kind: 'opened';
      readonly id: string;
      readonly docId: string;
      readonly selection: ComposerSessionSelection;
    }
  | {
      readonly kind: 'opened-unbound';
      readonly id: string;
      readonly selection: ComposerSessionSelection;
    }
  | { readonly kind: 'submitted' }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'document-resolved'; readonly docId: string }
  | { readonly kind: 'document-replaced' };

export type ComposerSessionEventKind = ComposerSessionEvent['kind'];

export type ComposerSessionStep =
  | { readonly kind: 'move'; readonly to: ComposerSessionStateKind }
  | { readonly kind: 'stay' };

const stay: ComposerSessionStep = { kind: 'stay' };
const move = (to: ComposerSessionStateKind): ComposerSessionStep => ({ kind: 'move', to });

export const COMPOSER_SESSION_TRANSITIONS: Readonly<
  Record<ComposerSessionEventKind, Readonly<Record<ComposerSessionStateKind, ComposerSessionStep>>>
> = {
  opened: { closed: move('open'), waiting: move('open'), open: move('open') },
  'opened-unbound': { closed: move('waiting'), waiting: move('waiting'), open: move('waiting') },
  submitted: { closed: stay, waiting: move('closed'), open: move('closed') },
  dismissed: { closed: stay, waiting: move('closed'), open: move('closed') },
  'document-resolved': { closed: stay, waiting: move('open'), open: stay },
  'document-replaced': { closed: stay, waiting: move('closed'), open: move('closed') },
};

export const COMPOSER_SESSION_CLOSED: ComposerSessionState = Object.freeze({ kind: 'closed' });

function enter(
  state: ComposerSessionState,
  event: ComposerSessionEvent,
  to: ComposerSessionStateKind,
): ComposerSessionState {
  switch (to) {
    case 'closed':
      return COMPOSER_SESSION_CLOSED;
    case 'waiting':
      if (event.kind !== 'opened-unbound')
        throw new Error(`a composer session cannot wait on ${event.kind}`);
      return { kind: 'waiting', on: 'document', id: event.id, selection: event.selection };
    case 'open':
      if (event.kind === 'opened') {
        return { kind: 'open', id: event.id, docId: event.docId, selection: event.selection };
      }
      if (state.kind !== 'waiting' || event.kind !== 'document-resolved')
        throw new Error(`a composer session cannot open on ${event.kind}`);
      return { kind: 'open', id: state.id, docId: event.docId, selection: state.selection };
  }
}

export function stepComposerSession(
  state: ComposerSessionState,
  event: ComposerSessionEvent,
): { readonly step: ComposerSessionStep; readonly next: ComposerSessionState } {
  const step = COMPOSER_SESSION_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export function composerSessionShows(state: ComposerSessionState, docId: string | null): boolean {
  switch (state.kind) {
    case 'closed':
      return false;
    case 'waiting':
      return true;
    case 'open':
      return docId === null || state.docId === docId;
  }
}

export type ComposerSessionWait = Extract<ComposerSessionState, { readonly kind: 'waiting' }>['on'];

export type ComposerSessionLabel = 'closed' | 'open' | `waiting:${ComposerSessionWait}`;

export function composerSessionLabel(state: ComposerSessionState): ComposerSessionLabel {
  return state.kind === 'waiting' ? `waiting:${state.on}` : state.kind;
}
