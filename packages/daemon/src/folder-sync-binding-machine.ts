import type { FolderSyncIdentity } from '@inkeep/openknowledge-core/public-api';
import { jitterBackoff } from './stuck-registry.ts';

const FIRST_REFUSAL_RECHECK_MS = 60_000;
const MAX_REFUSAL_RECHECK_MS = 60 * 60_000;

export function nextRefusalRecheckMs(previousMs: number | undefined): number {
  return previousMs === undefined
    ? FIRST_REFUSAL_RECHECK_MS
    : Math.min(previousMs * 2, MAX_REFUSAL_RECHECK_MS);
}

export type Registration =
  | { readonly kind: 'identified'; readonly identity: FolderSyncIdentity }
  | { readonly kind: 'unidentified' };

export type FolderSyncBindingState =
  | { readonly kind: 'unregistered' }
  | {
      readonly kind: 'registering';
      readonly startedAt: number;
      readonly registration: Promise<Registration>;
    }
  | { readonly kind: 'identified'; readonly identity: FolderSyncIdentity }
  | { readonly kind: 'unidentified'; readonly recheckAt: number; readonly recheckMs: number }
  | { readonly kind: 'reprobing'; readonly startedAt: number; readonly recheckMs: number };

export type FolderSyncBindingStateKind = FolderSyncBindingState['kind'];

export type FolderSyncBindingEvent =
  | {
      readonly kind: 'registration-started';
      readonly at: number;
      readonly registration: Promise<Registration>;
    }
  | { readonly kind: 'pause-over'; readonly at: number }
  | { readonly kind: 'registered'; readonly identity: FolderSyncIdentity }
  | { readonly kind: 'registration-refused'; readonly roll: number }
  | { readonly kind: 'registration-unanswered'; readonly roll: number }
  | { readonly kind: 'binding-not-current' };

export type FolderSyncBindingEventKind = FolderSyncBindingEvent['kind'];

export type FolderSyncBindingRefusal =
  | 'already-registering'
  | 'already-registered'
  | 'not-unidentified'
  | 'not-registering'
  | 'not-identified';

export type FolderSyncBindingStep =
  | { readonly kind: 'move'; readonly to: FolderSyncBindingStateKind }
  | { readonly kind: 'refuse'; readonly refusal: FolderSyncBindingRefusal };

const move = (to: FolderSyncBindingStateKind): FolderSyncBindingStep => ({ kind: 'move', to });
const refuse = (refusal: FolderSyncBindingRefusal): FolderSyncBindingStep => ({
  kind: 'refuse',
  refusal,
});
const notRegistering = refuse('not-registering');

export const FOLDER_SYNC_BINDING_TRANSITIONS: Readonly<
  Record<
    FolderSyncBindingEventKind,
    Readonly<Record<FolderSyncBindingStateKind, FolderSyncBindingStep>>
  >
> = {
  'registration-started': {
    unregistered: move('registering'),
    registering: refuse('already-registering'),
    identified: refuse('already-registered'),
    unidentified: refuse('already-registered'),
    reprobing: refuse('already-registering'),
  },
  'pause-over': {
    unregistered: refuse('not-unidentified'),
    registering: refuse('not-unidentified'),
    identified: refuse('not-unidentified'),
    unidentified: move('reprobing'),
    reprobing: refuse('not-unidentified'),
  },
  registered: {
    unregistered: notRegistering,
    registering: move('identified'),
    identified: notRegistering,
    unidentified: notRegistering,
    reprobing: move('identified'),
  },
  'registration-refused': {
    unregistered: notRegistering,
    registering: move('unidentified'),
    identified: notRegistering,
    unidentified: notRegistering,
    reprobing: move('unidentified'),
  },
  'registration-unanswered': {
    unregistered: notRegistering,
    registering: move('unregistered'),
    identified: notRegistering,
    unidentified: notRegistering,
    reprobing: move('unidentified'),
  },
  'binding-not-current': {
    unregistered: refuse('not-identified'),
    registering: refuse('not-identified'),
    identified: move('unregistered'),
    unidentified: refuse('not-identified'),
    reprobing: refuse('not-identified'),
  },
};

export const FOLDER_SYNC_UNREGISTERED: FolderSyncBindingState = Object.freeze({
  kind: 'unregistered',
});

type Settling = Extract<FolderSyncBindingState, { readonly kind: 'registering' | 'reprobing' }>;

function unidentifiedAfter(state: Settling, roll: number): FolderSyncBindingState {
  const recheckMs = nextRefusalRecheckMs(state.kind === 'reprobing' ? state.recheckMs : undefined);
  return {
    kind: 'unidentified',
    recheckAt: state.startedAt + jitterBackoff(recheckMs, () => roll),
    recheckMs,
  };
}

function isSettling(state: FolderSyncBindingState): state is Settling {
  return state.kind === 'registering' || state.kind === 'reprobing';
}

function enter(
  state: FolderSyncBindingState,
  event: FolderSyncBindingEvent,
): FolderSyncBindingState {
  switch (event.kind) {
    case 'registration-started':
      return { kind: 'registering', startedAt: event.at, registration: event.registration };
    case 'pause-over':
      return state.kind === 'unidentified'
        ? { kind: 'reprobing', startedAt: event.at, recheckMs: state.recheckMs }
        : state;
    case 'registered':
      return { kind: 'identified', identity: event.identity };
    case 'registration-refused':
      return isSettling(state) ? unidentifiedAfter(state, event.roll) : state;
    case 'registration-unanswered':
      if (state.kind === 'registering') return FOLDER_SYNC_UNREGISTERED;
      return state.kind === 'reprobing' ? unidentifiedAfter(state, event.roll) : state;
    case 'binding-not-current':
      return FOLDER_SYNC_UNREGISTERED;
  }
}

export function stepFolderSyncBinding(
  state: FolderSyncBindingState,
  event: FolderSyncBindingEvent,
): { readonly step: FolderSyncBindingStep; readonly next: FolderSyncBindingState } {
  const step = FOLDER_SYNC_BINDING_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}
