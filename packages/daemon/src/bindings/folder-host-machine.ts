import { jitterBackoff } from '../stuck-registry.ts';

export type FolderHostState<Host> =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'starting';
      readonly host: Host;
      readonly retries: number;
      readonly requested: boolean;
    }
  | { readonly kind: 'answering'; readonly host: Host }
  | { readonly kind: 'failing'; readonly host: Host }
  | { readonly kind: 'failing-retryable'; readonly host: Host; readonly retries: number }
  | { readonly kind: 'waiting-for-retry'; readonly retries: number }
  | { readonly kind: 'retry-requested' }
  | { readonly kind: 'failing-retry-requested'; readonly host: Host }
  | { readonly kind: 'stopping-answering'; readonly host: Host }
  | { readonly kind: 'stopping'; readonly host: Host }
  | { readonly kind: 'held'; readonly host: Host };

export type FolderHostStateKind = FolderHostState<unknown>['kind'];

export type FolderHostEvent<Host> =
  | { readonly kind: 'forked'; readonly host: Host }
  | { readonly kind: 'start-failed-retryable' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'host-failed-to-start' }
  | { readonly kind: 'host-failed-retryable' }
  | { readonly kind: 'retry-requested' }
  | { readonly kind: 'host-shutdown-error' }
  | { readonly kind: 'shutdown-posted' }
  | { readonly kind: 'answers-withdrawn' }
  | { readonly kind: 'host-stopped' }
  | { readonly kind: 'shutdown-pending' }
  | { readonly kind: 'shutdown-settled' }
  | { readonly kind: 'exited' }
  | { readonly kind: 'stop-finished' }
  | { readonly kind: 'retry-wait-ended' };

export type FolderHostEventKind = FolderHostEvent<unknown>['kind'];

export type FolderHostRefusal = 'host-alive' | 'no-host' | 'not-stopping' | 'held';

export type FolderHostStep =
  | { readonly kind: 'move'; readonly to: FolderHostStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: FolderHostRefusal };

const stay: FolderHostStep = { kind: 'stay' };
const move = (to: FolderHostStateKind): FolderHostStep => ({ kind: 'move', to });
const refuse = (refusal: FolderHostRefusal): FolderHostStep => ({ kind: 'refuse', refusal });
const hostAlive = refuse('host-alive');
const noHost = refuse('no-host');
const notStopping = refuse('not-stopping');

export const FOLDER_HOST_TRANSITIONS: Readonly<
  Record<FolderHostEventKind, Readonly<Record<FolderHostStateKind, FolderHostStep>>>
> = {
  forked: {
    idle: move('starting'),
    starting: hostAlive,
    answering: hostAlive,
    failing: hostAlive,
    'failing-retryable': hostAlive,
    'waiting-for-retry': move('starting'),
    'retry-requested': move('starting'),
    'failing-retry-requested': hostAlive,
    'stopping-answering': hostAlive,
    stopping: hostAlive,
    held: hostAlive,
  },
  'start-failed-retryable': {
    idle: move('waiting-for-retry'),
    starting: hostAlive,
    answering: hostAlive,
    failing: hostAlive,
    'failing-retryable': hostAlive,
    'waiting-for-retry': move('waiting-for-retry'),
    'retry-requested': move('waiting-for-retry'),
    'failing-retry-requested': hostAlive,
    'stopping-answering': hostAlive,
    stopping: hostAlive,
    held: hostAlive,
  },
  ready: {
    idle: noHost,
    starting: move('answering'),
    answering: stay,
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: move('stopping-answering'),
    held: stay,
  },
  'host-failed-to-start': {
    idle: noHost,
    starting: move('failing'),
    answering: move('failing'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': move('stopping'),
    stopping: stay,
    held: stay,
  },
  'host-failed-retryable': {
    idle: noHost,
    starting: move('failing-retryable'),
    answering: move('failing-retryable'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': move('stopping'),
    stopping: stay,
    held: stay,
  },
  'retry-requested': {
    idle: stay,
    starting: stay,
    answering: stay,
    failing: stay,
    'failing-retryable': move('failing-retry-requested'),
    'waiting-for-retry': move('retry-requested'),
    'retry-requested': stay,
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: stay,
    held: stay,
  },
  'host-shutdown-error': {
    idle: noHost,
    starting: move('stopping'),
    answering: move('stopping'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': move('stopping'),
    stopping: stay,
    held: stay,
  },
  'shutdown-posted': {
    idle: noHost,
    starting: move('stopping'),
    answering: move('stopping-answering'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: stay,
    held: stay,
  },
  'answers-withdrawn': {
    idle: stay,
    starting: move('stopping'),
    answering: move('stopping'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': stay,
    'retry-requested': stay,
    'failing-retry-requested': stay,
    'stopping-answering': move('stopping'),
    stopping: stay,
    held: stay,
  },
  'host-stopped': {
    idle: noHost,
    starting: move('stopping'),
    answering: move('stopping-answering'),
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: stay,
    held: stay,
  },
  'shutdown-pending': {
    idle: noHost,
    starting: move('held'),
    answering: move('held'),
    failing: move('held'),
    'failing-retryable': move('held'),
    'waiting-for-retry': noHost,
    'retry-requested': noHost,
    'failing-retry-requested': move('held'),
    'stopping-answering': move('held'),
    stopping: move('held'),
    held: stay,
  },
  'shutdown-settled': {
    idle: stay,
    starting: stay,
    answering: stay,
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': stay,
    'retry-requested': stay,
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: stay,
    held: move('stopping'),
  },
  exited: {
    idle: stay,
    starting: move('idle'),
    answering: move('idle'),
    failing: move('idle'),
    'failing-retryable': move('waiting-for-retry'),
    'waiting-for-retry': stay,
    'retry-requested': stay,
    'failing-retry-requested': move('retry-requested'),
    'stopping-answering': move('idle'),
    stopping: move('idle'),
    held: move('idle'),
  },
  'stop-finished': {
    idle: stay,
    starting: notStopping,
    answering: notStopping,
    failing: move('idle'),
    'failing-retryable': move('idle'),
    'waiting-for-retry': move('idle'),
    'retry-requested': move('idle'),
    'failing-retry-requested': move('idle'),
    'stopping-answering': move('idle'),
    stopping: move('idle'),
    held: refuse('held'),
  },
  'retry-wait-ended': {
    idle: stay,
    starting: stay,
    answering: stay,
    failing: stay,
    'failing-retryable': stay,
    'waiting-for-retry': move('idle'),
    'retry-requested': move('idle'),
    'failing-retry-requested': stay,
    'stopping-answering': stay,
    stopping: stay,
    held: stay,
  },
};

const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;

export function folderStartRetryDelayMs(retries: number, random: () => number): number {
  return jitterBackoff(Math.min(RETRY_FIRST_MS * 2 ** (retries - 1), RETRY_MAX_MS), random);
}

export const FOLDER_HOST_IDLE: FolderHostState<never> = Object.freeze({ kind: 'idle' });

const FOLDER_HOST_RETRY_REQUESTED: FolderHostState<never> = Object.freeze({
  kind: 'retry-requested',
});

export function folderHostProcess<Host>(state: FolderHostState<Host>): Host | null {
  return state.kind === 'idle' ||
    state.kind === 'waiting-for-retry' ||
    state.kind === 'retry-requested'
    ? null
    : state.host;
}

export function folderHostRetries(state: FolderHostState<unknown>): number {
  return state.kind === 'starting' ||
    state.kind === 'failing-retryable' ||
    state.kind === 'waiting-for-retry'
    ? state.retries
    : 0;
}

function enter<Host>(
  state: FolderHostState<Host>,
  event: FolderHostEvent<Host>,
  to: FolderHostStateKind,
): FolderHostState<Host> {
  const retries = folderHostRetries(state);
  if (event.kind === 'forked')
    return {
      kind: 'starting',
      host: event.host,
      retries,
      requested: state.kind === 'retry-requested',
    };
  if (to === 'waiting-for-retry')
    return {
      kind: 'waiting-for-retry',
      retries: state.kind === 'failing-retryable' ? retries : retries + 1,
    };
  if (to === 'retry-requested') return FOLDER_HOST_RETRY_REQUESTED;
  if (
    state.kind === 'idle' ||
    state.kind === 'waiting-for-retry' ||
    state.kind === 'retry-requested' ||
    to === 'idle'
  )
    return FOLDER_HOST_IDLE;
  switch (to) {
    case 'failing-retryable':
      return { kind: 'failing-retryable', host: state.host, retries: retries + 1 };
    case 'starting':
      return { kind: 'starting', host: state.host, retries, requested: false };
    case 'answering':
    case 'failing':
    case 'failing-retry-requested':
    case 'stopping-answering':
    case 'stopping':
    case 'held':
      return { kind: to, host: state.host };
  }
}

export function stepFolderHost<Host>(
  state: FolderHostState<Host>,
  event: FolderHostEvent<Host>,
): { readonly step: FolderHostStep; readonly next: FolderHostState<Host> } {
  const step = FOLDER_HOST_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export function folderHostAnswers(state: FolderHostState<unknown>): boolean {
  return state.kind === 'answering' || state.kind === 'stopping-answering';
}

export function folderHostRunning(state: FolderHostState<unknown>): boolean {
  return state.kind === 'starting' || state.kind === 'answering';
}

export function folderHostRetrying(state: FolderHostState<unknown>): boolean {
  return folderHostRetries(state) > 0;
}

export function folderHostRetryRequested(state: FolderHostState<unknown>): boolean {
  return (
    state.kind === 'retry-requested' ||
    state.kind === 'failing-retry-requested' ||
    (state.kind === 'starting' && state.requested)
  );
}
