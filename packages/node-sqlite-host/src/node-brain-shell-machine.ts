export type NodeBrainShellState =
  | { readonly kind: 'booting' }
  | { readonly kind: 'serving' }
  | { readonly kind: 'importing-again' }
  | { readonly kind: 'closing'; readonly booted: boolean };

export type NodeBrainShellStateKind = NodeBrainShellState['kind'];

export type NodeBrainShellEvent =
  | { readonly kind: 'listening' }
  | { readonly kind: 'import-again-requested' }
  | { readonly kind: 'import-again-finished' }
  | { readonly kind: 'import-again-failed' }
  | { readonly kind: 'close-requested' };

export type NodeBrainShellEventKind = NodeBrainShellEvent['kind'];

export type NodeBrainShellRefusal = 'not-booting' | 'not-serving' | 'not-importing';

export type NodeBrainShellStep =
  | { readonly kind: 'move'; readonly to: NodeBrainShellStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: NodeBrainShellRefusal };

const stay: NodeBrainShellStep = { kind: 'stay' };
const move = (to: NodeBrainShellStateKind): NodeBrainShellStep => ({ kind: 'move', to });
const refuse = (refusal: NodeBrainShellRefusal): NodeBrainShellStep => ({
  kind: 'refuse',
  refusal,
});

export const NODE_BRAIN_SHELL_TRANSITIONS: Readonly<
  Record<NodeBrainShellEventKind, Readonly<Record<NodeBrainShellStateKind, NodeBrainShellStep>>>
> = {
  listening: {
    booting: move('serving'),
    serving: refuse('not-booting'),
    'importing-again': refuse('not-booting'),
    closing: refuse('not-booting'),
  },
  'import-again-requested': {
    booting: refuse('not-serving'),
    serving: move('importing-again'),
    'importing-again': stay,
    closing: stay,
  },
  'import-again-finished': {
    booting: refuse('not-importing'),
    serving: refuse('not-importing'),
    'importing-again': move('serving'),
    closing: stay,
  },
  'import-again-failed': {
    booting: refuse('not-importing'),
    serving: refuse('not-importing'),
    'importing-again': move('closing'),
    closing: stay,
  },
  'close-requested': {
    booting: move('closing'),
    serving: move('closing'),
    'importing-again': move('closing'),
    closing: stay,
  },
};

export const NODE_BRAIN_SHELL_BOOTING: NodeBrainShellState = Object.freeze({
  kind: 'booting',
});

function enter(state: NodeBrainShellState, event: NodeBrainShellEvent): NodeBrainShellState {
  switch (event.kind) {
    case 'listening':
    case 'import-again-finished':
      return { kind: 'serving' };
    case 'import-again-requested':
      return { kind: 'importing-again' };
    case 'import-again-failed':
    case 'close-requested':
      return { kind: 'closing', booted: state.kind !== 'booting' };
  }
}

export function stepNodeBrainShell(
  state: NodeBrainShellState,
  event: NodeBrainShellEvent,
): { readonly step: NodeBrainShellStep; readonly next: NodeBrainShellState } {
  const step = NODE_BRAIN_SHELL_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}
