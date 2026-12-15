export type CoordinatorLifecycleState =
  | { readonly kind: 'starting' }
  | { readonly kind: 'held-at-start' }
  | { readonly kind: 'activating'; readonly activation: Promise<void> }
  | { readonly kind: 'activating-held'; readonly activation: Promise<void> }
  | { readonly kind: 'waiting-for-initial-scan' }
  | { readonly kind: 'active' }
  | { readonly kind: 'stopping'; readonly done: Promise<void> }
  | { readonly kind: 'draining'; readonly done: Promise<void> }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'stop-refused' };

export type CoordinatorLifecycleStateKind = CoordinatorLifecycleState['kind'];

export type CoordinatorLifecycleEvent =
  | { readonly kind: 'held' }
  | { readonly kind: 'activation-started'; readonly activation: Promise<void> }
  | { readonly kind: 'activated' }
  | { readonly kind: 'activation-ended' }
  | { readonly kind: 'schedule-started' }
  | { readonly kind: 'stop-requested'; readonly done: Promise<void> }
  | { readonly kind: 'inputs-closed' }
  | { readonly kind: 'stop-finished' }
  | { readonly kind: 'stop-failed' }
  | { readonly kind: 'stop-refused' };

export type CoordinatorLifecycleEventKind = CoordinatorLifecycleEvent['kind'];

export type CoordinatorLifecycleRefusal =
  | 'activating'
  | 'activated'
  | 'not-activating'
  | 'not-activated'
  | 'stopping'
  | 'not-stopping';

export type CoordinatorLifecycleStep =
  | { readonly kind: 'move'; readonly to: CoordinatorLifecycleStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: CoordinatorLifecycleRefusal };

const stay: CoordinatorLifecycleStep = { kind: 'stay' };
const move = (to: CoordinatorLifecycleStateKind): CoordinatorLifecycleStep => ({
  kind: 'move',
  to,
});
const refuse = (refusal: CoordinatorLifecycleRefusal): CoordinatorLifecycleStep => ({
  kind: 'refuse',
  refusal,
});
const activating = refuse('activating');
const activated = refuse('activated');
const stopping = refuse('stopping');
const notStopping = refuse('not-stopping');

export const COORDINATOR_LIFECYCLE_TRANSITIONS: Readonly<
  Record<
    CoordinatorLifecycleEventKind,
    Readonly<Record<CoordinatorLifecycleStateKind, CoordinatorLifecycleStep>>
  >
> = {
  held: {
    starting: move('held-at-start'),
    'held-at-start': stay,
    activating,
    'activating-held': activating,
    'waiting-for-initial-scan': activated,
    active: activated,
    stopping,
    draining: stopping,
    stopped: stopping,
    'stop-refused': stopping,
  },
  'activation-started': {
    starting: move('activating'),
    'held-at-start': move('activating-held'),
    activating,
    'activating-held': activating,
    'waiting-for-initial-scan': activated,
    active: activated,
    stopping,
    draining: stopping,
    stopped: stopping,
    'stop-refused': stopping,
  },
  activated: {
    starting: refuse('not-activating'),
    'held-at-start': refuse('not-activating'),
    activating: move('waiting-for-initial-scan'),
    'activating-held': move('active'),
    'waiting-for-initial-scan': stay,
    active: stay,
    stopping,
    draining: stopping,
    stopped: stopping,
    'stop-refused': stopping,
  },
  'activation-ended': {
    starting: stay,
    'held-at-start': stay,
    activating: move('starting'),
    'activating-held': move('held-at-start'),
    'waiting-for-initial-scan': stay,
    active: stay,
    stopping: stay,
    draining: stay,
    stopped: stay,
    'stop-refused': stay,
  },
  'schedule-started': {
    starting: refuse('not-activated'),
    'held-at-start': stay,
    activating: refuse('not-activated'),
    'activating-held': stay,
    'waiting-for-initial-scan': move('active'),
    active: stay,
    stopping: stay,
    draining: stay,
    stopped: stay,
    'stop-refused': stay,
  },
  'stop-requested': {
    starting: move('stopping'),
    'held-at-start': move('stopping'),
    activating: move('stopping'),
    'activating-held': move('stopping'),
    'waiting-for-initial-scan': move('stopping'),
    active: move('stopping'),
    stopping,
    draining: stopping,
    stopped: stopping,
    'stop-refused': move('draining'),
  },
  'inputs-closed': {
    starting: notStopping,
    'held-at-start': notStopping,
    activating: notStopping,
    'activating-held': notStopping,
    'waiting-for-initial-scan': notStopping,
    active: notStopping,
    stopping: move('draining'),
    draining: stay,
    stopped: notStopping,
    'stop-refused': notStopping,
  },
  'stop-finished': {
    starting: notStopping,
    'held-at-start': notStopping,
    activating: notStopping,
    'activating-held': notStopping,
    'waiting-for-initial-scan': notStopping,
    active: notStopping,
    stopping: move('stopped'),
    draining: move('stopped'),
    stopped: notStopping,
    'stop-refused': notStopping,
  },
  'stop-failed': {
    starting: notStopping,
    'held-at-start': notStopping,
    activating: notStopping,
    'activating-held': notStopping,
    'waiting-for-initial-scan': notStopping,
    active: notStopping,
    stopping: move('stopped'),
    draining: move('stopped'),
    stopped: notStopping,
    'stop-refused': notStopping,
  },
  'stop-refused': {
    starting: notStopping,
    'held-at-start': notStopping,
    activating: notStopping,
    'activating-held': notStopping,
    'waiting-for-initial-scan': notStopping,
    active: notStopping,
    stopping: move('stop-refused'),
    draining: move('stop-refused'),
    stopped: notStopping,
    'stop-refused': notStopping,
  },
};

export const COORDINATOR_STARTING: CoordinatorLifecycleState = Object.freeze({ kind: 'starting' });

function enter(
  state: CoordinatorLifecycleState,
  event: CoordinatorLifecycleEvent,
  to: CoordinatorLifecycleStateKind,
): CoordinatorLifecycleState {
  switch (to) {
    case 'activating':
    case 'activating-held':
      return event.kind === 'activation-started'
        ? { kind: to, activation: event.activation }
        : state;
    case 'stopping':
    case 'draining':
      if (event.kind === 'stop-requested') return { kind: to, done: event.done };
      return state.kind === 'stopping' ? { kind: to, done: state.done } : state;
    case 'starting':
    case 'held-at-start':
    case 'waiting-for-initial-scan':
    case 'active':
    case 'stopped':
    case 'stop-refused':
      return { kind: to };
  }
}

export function stepCoordinatorLifecycle(
  state: CoordinatorLifecycleState,
  event: CoordinatorLifecycleEvent,
): { readonly step: CoordinatorLifecycleStep; readonly next: CoordinatorLifecycleState } {
  const step = COORDINATOR_LIFECYCLE_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export function coordinatorStopRequested(state: CoordinatorLifecycleState): boolean {
  return (
    state.kind === 'stopping' ||
    state.kind === 'draining' ||
    state.kind === 'stopped' ||
    state.kind === 'stop-refused'
  );
}

export function coordinatorInputsClosed(state: CoordinatorLifecycleState): boolean {
  return state.kind === 'draining' || state.kind === 'stopped' || state.kind === 'stop-refused';
}

export function coordinatorActivated(state: CoordinatorLifecycleState): boolean {
  return state.kind === 'waiting-for-initial-scan' || state.kind === 'active';
}
