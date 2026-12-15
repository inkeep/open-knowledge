export type HandoffWriteState =
  | { readonly kind: 'written' }
  | { readonly kind: 'unwritten'; readonly brains: readonly string[] }
  | { readonly kind: 'closed'; readonly unwritten: readonly string[] };

export type HandoffWriteEvent =
  | { readonly kind: 'saved' }
  | { readonly kind: 'save-failed'; readonly brains: readonly string[] }
  | { readonly kind: 'retry-failed' }
  | { readonly kind: 'closing' };

export type HandoffWriteEffect = 'arm-retry' | 'cancel-retry' | 'flush';

export const HANDOFFS_WRITTEN: HandoffWriteState = Object.freeze({ kind: 'written' });

const union = (held: readonly string[], added: readonly string[]): readonly string[] => [
  ...new Set([...held, ...added]),
];

export function unwrittenHandoffs(state: HandoffWriteState): readonly string[] {
  switch (state.kind) {
    case 'written':
      return [];
    case 'unwritten':
      return state.brains;
    case 'closed':
      return state.unwritten;
  }
}

export function stepHandoffWrites(
  state: HandoffWriteState,
  event: HandoffWriteEvent,
): {
  readonly next: HandoffWriteState;
  readonly effects: readonly HandoffWriteEffect[];
  readonly lost: readonly string[];
} {
  switch (event.kind) {
    case 'saved':
      return {
        next: state.kind === 'closed' ? { kind: 'closed', unwritten: [] } : HANDOFFS_WRITTEN,
        effects: state.kind === 'unwritten' ? ['cancel-retry'] : [],
        lost: [],
      };
    case 'save-failed': {
      const brains = union(unwrittenHandoffs(state), event.brains);
      if (state.kind === 'closed')
        return { next: { kind: 'closed', unwritten: [] }, effects: [], lost: brains };
      return {
        next: { kind: 'unwritten', brains },
        effects: state.kind === 'written' ? ['arm-retry'] : [],
        lost: [],
      };
    }
    case 'retry-failed':
      return {
        next: state,
        effects: state.kind === 'unwritten' ? ['arm-retry'] : [],
        lost: [],
      };
    case 'closing': {
      if (state.kind === 'closed') return { next: state, effects: [], lost: [] };
      const unwritten = unwrittenHandoffs(state);
      return {
        next: { kind: 'closed', unwritten },
        effects: unwritten.length > 0 ? ['cancel-retry', 'flush'] : ['cancel-retry'],
        lost: [],
      };
    }
  }
}
