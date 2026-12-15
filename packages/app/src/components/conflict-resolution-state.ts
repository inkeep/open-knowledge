export type ConflictAnnouncement =
  | { readonly kind: 'remaining'; readonly count: number }
  | { readonly kind: 'all-resolved' }
  | { readonly kind: 'unavailable' };

interface Resolution<Kind extends 'resolving' | 'resolved'> {
  readonly kind: Kind;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly announcement: ConflictAnnouncement | null;
}

export type ConflictSession =
  | Resolution<'resolving'>
  | Resolution<'resolved'>
  | { readonly kind: 'unreadable'; readonly announcement: ConflictAnnouncement | null };

export interface ConflictResolutionState {
  readonly session: ConflictSession;
  readonly saving: boolean;
}

export type ConflictResolutionEvent =
  | { readonly kind: 'started' }
  | { readonly kind: 'read'; readonly resolved: boolean }
  | { readonly kind: 'parse-mismatched' }
  | {
      readonly kind: 'shown';
      readonly resolved: boolean;
      readonly remaining: number;
      readonly canUndo: boolean;
      readonly canRedo: boolean;
    }
  | { readonly kind: 'refused' }
  | { readonly kind: 'apply-started' }
  | { readonly kind: 'apply-settled' };

const NEW_SESSION: ConflictSession = {
  kind: 'resolving',
  canUndo: false,
  canRedo: false,
  announcement: null,
};

export const NEW_CONFLICT_RESOLUTION: ConflictResolutionState = {
  session: NEW_SESSION,
  saving: false,
};

function withSession(
  state: ConflictResolutionState,
  session: ConflictSession,
): ConflictResolutionState {
  return session === state.session ? state : { ...state, session };
}

function transitionSession(
  session: ConflictSession,
  event: Exclude<ConflictResolutionEvent, { kind: 'started' | 'apply-started' | 'apply-settled' }>,
): ConflictSession {
  switch (event.kind) {
    case 'read':
      return session.kind === 'resolving' && event.resolved
        ? { ...session, kind: 'resolved' }
        : session;
    case 'parse-mismatched':
      return session.kind === 'unreadable'
        ? session
        : { kind: 'unreadable', announcement: session.announcement };
    case 'shown':
      if (session.kind === 'unreadable') return session;
      return {
        kind: event.resolved ? 'resolved' : 'resolving',
        canUndo: event.canUndo,
        canRedo: event.canRedo,
        announcement: event.resolved
          ? { kind: 'all-resolved' }
          : { kind: 'remaining', count: event.remaining },
      };
    case 'refused':
      return { ...session, announcement: { kind: 'unavailable' } };
  }
}

export function transitionConflictResolution(
  state: ConflictResolutionState,
  event: ConflictResolutionEvent,
): ConflictResolutionState {
  switch (event.kind) {
    case 'started':
      return withSession(state, NEW_SESSION);
    case 'apply-started':
      return state.session.kind === 'resolved' && !state.saving
        ? { ...state, saving: true }
        : state;
    case 'apply-settled':
      return state.saving ? { ...state, saving: false } : state;
    case 'shown':
    case 'read':
    case 'parse-mismatched':
    case 'refused':
      return withSession(state, transitionSession(state.session, event));
  }
}

export function resolutionEditable(
  state: ConflictResolutionState,
): Resolution<'resolving'> | Resolution<'resolved'> | null {
  const { session } = state;
  return !state.saving && session.kind !== 'unreadable' ? session : null;
}
