export type PageAccountSession =
  | { readonly kind: 'unbound' }
  | { readonly kind: 'bound'; readonly accountId: string }
  | { readonly kind: 'account-changed'; readonly accountId: string | null }
  | {
      readonly kind: 'ended';
      readonly accountId: string | null;
      readonly accountChanged: boolean;
    };

export type PageAccountSignOut = { readonly kind: 'idle' } | { readonly kind: 'signing-out' };

export interface PageAccountState {
  readonly session: PageAccountSession;
  readonly signOut: PageAccountSignOut;
}

export type PageAccountEvent =
  | { readonly kind: 'account-answered'; readonly accountId: string }
  | { readonly kind: 'another-account-answered' }
  | { readonly kind: 'session-ended' }
  | { readonly kind: 'sign-out-began' }
  | { readonly kind: 'sign-out-cancelled' };

export const PAGE_ACCOUNT_START: PageAccountState = {
  session: { kind: 'unbound' },
  signOut: { kind: 'idle' },
};

export function boundAccountId(session: PageAccountSession): string | null {
  return session.kind === 'unbound' ? null : session.accountId;
}

export function accountChangeNoted(session: PageAccountSession): boolean {
  if (session.kind === 'account-changed') return true;
  return session.kind === 'ended' && session.accountChanged;
}

function bind(session: PageAccountSession, accountId: string): PageAccountSession {
  switch (session.kind) {
    case 'unbound':
      return { kind: 'bound', accountId };
    case 'bound':
      return session;
    case 'account-changed':
    case 'ended':
      return session.accountId === null ? { ...session, accountId } : session;
  }
}

function noteAnotherAccount(session: PageAccountSession): PageAccountSession {
  switch (session.kind) {
    case 'unbound':
      return { kind: 'account-changed', accountId: null };
    case 'bound':
      return { kind: 'account-changed', accountId: session.accountId };
    case 'account-changed':
      return session;
    case 'ended':
      return session.accountChanged ? session : { ...session, accountChanged: true };
  }
}

function end(session: PageAccountSession): PageAccountSession {
  return session.kind === 'ended'
    ? session
    : { kind: 'ended', accountId: boundAccountId(session), accountChanged: false };
}

function withSession(state: PageAccountState, session: PageAccountSession): PageAccountState {
  return session === state.session ? state : { ...state, session };
}

export function transitionPageAccount(
  state: PageAccountState,
  event: PageAccountEvent,
): PageAccountState {
  switch (event.kind) {
    case 'account-answered':
      return withSession(state, bind(state.session, event.accountId));
    case 'another-account-answered':
      return withSession(state, noteAnotherAccount(state.session));
    case 'session-ended':
      return withSession(state, end(state.session));
    case 'sign-out-began':
      return state.signOut.kind === 'signing-out'
        ? state
        : { ...state, signOut: { kind: 'signing-out' } };
    case 'sign-out-cancelled':
      return state.signOut.kind === 'idle' ? state : { ...state, signOut: { kind: 'idle' } };
  }
}
