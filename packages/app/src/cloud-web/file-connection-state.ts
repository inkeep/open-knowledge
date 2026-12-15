import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import type { ReadOnlyRejection } from '@/editor/read-only-document';
import type { BrainUnavailableReason } from '@/lib/brain-admission';

export type FileCheckRefusal = 'account-changed' | 'file-refused';

export type FileConnectionCause =
  | ReadOnlyRejection
  | FileCheckRefusal
  | 'check-failed'
  | 'still-denied';

export type FileCheckTrigger = 'disconnected' | 'admission-denied' | 'retry';

export type FileCheckAnswer<Target> =
  | { readonly kind: 'allowed'; readonly renamedTo: Target | null }
  | { readonly kind: 'refused'; readonly cause: FileCheckRefusal }
  | { readonly kind: 'could-not-connect' };

export type FileConnectionState =
  | { readonly kind: 'live'; readonly generation: number; readonly announceArrival: boolean }
  | {
      readonly kind: 'unavailable';
      readonly generation: number;
      readonly failure: BrainUnavailableReason;
      readonly cause: FileConnectionCause;
      readonly retry: { readonly announce: boolean } | null;
    };

export type FileConnectionEvent<Target> =
  | { readonly kind: 'rejected'; readonly rejection: ReadOnlyRejection }
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'rename-observed'; readonly answer: FileCheckAnswer<Target> }
  | { readonly kind: 'retry-requested'; readonly source: 'manual' | 'reconnect' }
  | {
      readonly kind: 'checked';
      readonly trigger: FileCheckTrigger;
      readonly generation: number;
      readonly answer: FileCheckAnswer<Target>;
    }
  | { readonly kind: 'arrival-announced' };

export type FileConnectionEffect<Target> =
  | { readonly kind: 'none' }
  | { readonly kind: 'check'; readonly trigger: FileCheckTrigger; readonly generation: number }
  | { readonly kind: 'follow-rename'; readonly target: Target; readonly announce: boolean };

export interface FileConnectionStep<Target> {
  readonly state: FileConnectionState;
  readonly effect: FileConnectionEffect<Target>;
}

export const FILE_REJECTION_OUTCOME = {
  [COLLABORATION_REJECTION.permissionDenied]: 'recheck',
  [COLLABORATION_REJECTION.residentLimit]: 'could-not-connect',
  [COLLABORATION_REJECTION.documentOpenTooLarge]: 'could-not-connect',
  [COLLABORATION_REJECTION.projectOpenFailed]: 'could-not-connect',
  'server-instance-mismatch': 'could-not-connect',
  'brain-mismatch': 'could-not-connect',
  'doc-lineage-mismatch': 'could-not-connect',
  'client-outdated': 'could-not-connect',
  'unknown-rejection': 'could-not-connect',
  'policy-close': 'could-not-connect',
  [CLOUD_AUTH_ERROR.principalMismatch]: 'refused',
  'doc-deleted': 'refused',
  [COLLABORATION_REJECTION.documentNotText]: 'refused',
  [COLLABORATION_REJECTION.editAccessRequired]: 'refused',
} as const satisfies Record<ReadOnlyRejection, BrainUnavailableReason | 'recheck'>;

export function liveFileConnection(announceArrival: boolean): FileConnectionState {
  return { kind: 'live', generation: 0, announceArrival };
}

function stay<Target>(state: FileConnectionState): FileConnectionStep<Target> {
  return { state, effect: { kind: 'none' } };
}

function check<Target>(
  state: FileConnectionState,
  trigger: FileCheckTrigger,
): FileConnectionStep<Target> {
  return { state, effect: { kind: 'check', trigger, generation: state.generation } };
}

function refusedAlready(state: FileConnectionState): boolean {
  return state.kind === 'unavailable' && state.failure === 'refused';
}

function fail<Target>(
  state: FileConnectionState,
  failure: BrainUnavailableReason,
  cause: FileConnectionCause,
): FileConnectionStep<Target> {
  const generation = state.generation + 1;
  if (state.kind === 'unavailable' && state.failure === 'refused' && failure !== 'refused')
    return stay({ ...state, generation, retry: null });
  return stay({ kind: 'unavailable', generation, failure, cause, retry: null });
}

function follow<Target>(
  state: FileConnectionState,
  target: Target,
  announce: boolean,
): FileConnectionStep<Target> {
  return { state, effect: { kind: 'follow-rename', target, announce } };
}

function answerRetry<Target>(
  state: FileConnectionState,
  answer: FileCheckAnswer<Target>,
): FileConnectionStep<Target> {
  if (state.kind !== 'unavailable' || state.retry === null) return stay(state);
  const { announce } = state.retry;
  const settled: FileConnectionState = { ...state, retry: null };
  switch (answer.kind) {
    case 'allowed':
      return answer.renamedTo === null
        ? stay({ kind: 'live', generation: state.generation, announceArrival: announce })
        : follow(settled, answer.renamedTo, announce);
    case 'refused':
      return fail(settled, 'refused', answer.cause);
    case 'could-not-connect':
      return stay({
        kind: 'unavailable',
        generation: state.generation + 1,
        failure: 'could-not-connect',
        cause: 'check-failed',
        retry: null,
      });
  }
}

function answerDisconnect<Target>(
  state: FileConnectionState,
  answer: FileCheckAnswer<Target>,
): FileConnectionStep<Target> {
  switch (answer.kind) {
    case 'allowed':
      return answer.renamedTo === null || refusedAlready(state)
        ? stay(state)
        : follow(state, answer.renamedTo, false);
    case 'refused':
      return fail(state, 'refused', answer.cause);
    case 'could-not-connect':
      return stay(state);
  }
}

function answerAdmission<Target>(
  state: FileConnectionState,
  answer: FileCheckAnswer<Target>,
): FileConnectionStep<Target> {
  switch (answer.kind) {
    case 'allowed':
      return answer.renamedTo === null || refusedAlready(state)
        ? fail(state, 'could-not-connect', 'still-denied')
        : follow(state, answer.renamedTo, false);
    case 'refused':
      return fail(state, 'refused', answer.cause);
    case 'could-not-connect':
      return fail(state, 'could-not-connect', 'check-failed');
  }
}

function answerRename<Target>(
  state: FileConnectionState,
  answer: FileCheckAnswer<Target>,
): FileConnectionStep<Target> {
  switch (answer.kind) {
    case 'allowed':
      if (refusedAlready(state)) return stay(state);
      return answer.renamedTo === null
        ? fail(state, 'could-not-connect', 'check-failed')
        : follow(state, answer.renamedTo, false);
    case 'refused':
      return fail(state, 'refused', answer.cause);
    case 'could-not-connect':
      return fail(state, 'could-not-connect', 'check-failed');
  }
}

function answerCheck<Target>(
  state: FileConnectionState,
  event: Extract<FileConnectionEvent<Target>, { readonly kind: 'checked' }>,
): FileConnectionStep<Target> {
  if (event.generation !== state.generation) return stay(state);
  switch (event.trigger) {
    case 'retry':
      return answerRetry(state, event.answer);
    case 'disconnected':
      return answerDisconnect(state, event.answer);
    case 'admission-denied':
      return answerAdmission(state, event.answer);
  }
}

export function stepFileConnection<Target>(
  state: FileConnectionState,
  event: FileConnectionEvent<Target>,
): FileConnectionStep<Target> {
  switch (event.kind) {
    case 'rejected': {
      const outcome = FILE_REJECTION_OUTCOME[event.rejection];
      return outcome === 'recheck'
        ? check(state, 'admission-denied')
        : fail(state, outcome, event.rejection);
    }
    case 'disconnected':
      return check(state, 'disconnected');
    case 'rename-observed':
      return answerRename(state, event.answer);
    case 'retry-requested': {
      if (state.kind === 'live' || state.failure === 'refused') return stay(state);
      const announce = event.source === 'manual';
      if (state.retry === null) return check({ ...state, retry: { announce } }, 'retry');
      return announce && !state.retry.announce
        ? stay({ ...state, retry: { announce } })
        : stay(state);
    }
    case 'checked':
      return answerCheck(state, event);
    case 'arrival-announced':
      return state.kind === 'live' && state.announceArrival
        ? stay({ ...state, announceArrival: false })
        : stay(state);
  }
}

export type FileConnectionLabel = 'live' | BrainUnavailableReason | 'retrying';

export function fileConnectionLabel(state: FileConnectionState): FileConnectionLabel {
  if (state.kind === 'live') return 'live';
  return state.retry === null ? state.failure : 'retrying';
}
