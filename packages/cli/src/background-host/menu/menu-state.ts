import type { CloudSnapshot } from '../../mcp/brain/federated-brains.ts';
import type { CloudReachCheck } from '../auth/host-auth.ts';
import {
  stepTransitionTable,
  type TransitionOutcome,
  type TransitionStep,
  type TransitionTable,
} from '../transition-table.ts';

export const CLOUD_MENU_REFRESH_MS = 5 * 60_000;
export const CLOUD_MENU_RETRY_MS = 30_000;

export type CloudAccountStatus = 'signed-in' | 'signed-out' | 'unknown';

export type CloudReachCheckState =
  | { readonly kind: 'due' }
  | { readonly kind: 'checking'; readonly since: number }
  | { readonly kind: 'checked'; readonly at: number };

export type CloudReachChecking = Extract<CloudReachCheckState, { readonly kind: 'checking' }>;

export type CloudMenuAccountState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unread' }
  | { readonly kind: 'signed-in' }
  | {
      readonly kind: 'signed-out';
      readonly reach: 'online' | 'offline';
      readonly check: CloudReachCheckState;
    }
  | { readonly kind: 'unknown'; readonly unreadable: boolean };

export type CloudAccountRead =
  | { readonly kind: 'idle'; readonly lastAt: number }
  | {
      readonly kind: 'reading';
      readonly since: number;
      readonly onEvent: boolean;
      readonly again: boolean;
    };

export type CloudMenuState = CloudMenuAccountState & {
  readonly read: CloudAccountRead;
  readonly refreshedAt: number;
};

export type CloudMenuKind = CloudMenuState['kind'];

export type CloudMenuEvent =
  | { readonly kind: 'opened'; readonly now: number; readonly listed: CloudSnapshot | undefined }
  | { readonly kind: 'account-changed'; readonly now: number }
  | {
      readonly kind: 'account-read';
      readonly now: number;
      readonly status: CloudAccountStatus;
      readonly listedSignedOut: boolean;
    }
  | { readonly kind: 'account-unreadable'; readonly now: number; readonly message: string }
  | {
      readonly kind: 'reach-checked';
      readonly check: CloudReachChecking;
      readonly reach: CloudReachCheck;
    }
  | {
      readonly kind: 'reach-check-failed';
      readonly check: CloudReachChecking;
      readonly message: string;
    };

export type CloudMenuEventKind = CloudMenuEvent['kind'];

export type CloudMenuRefusal = 'no-account' | 'not-reading' | 'stale-check';

export type CloudMenuEffect =
  | { readonly kind: 'read-account' }
  | { readonly kind: 'check-reach'; readonly check: CloudReachChecking }
  | { readonly kind: 'relist' }
  | { readonly kind: 'push' }
  | { readonly kind: 'log'; readonly message: string };

type CloudMenuStep = TransitionStep<CloudMenuState, CloudMenuRefusal, CloudMenuEffect>;
export type CloudMenuOutcome = TransitionOutcome<CloudMenuState, CloudMenuRefusal, CloudMenuEffect>;

type StateOf<K extends CloudMenuKind> = Extract<CloudMenuState, { readonly kind: K }>;
type EventOf<K extends CloudMenuEventKind> = Extract<CloudMenuEvent, { readonly kind: K }>;
type WithAccount = Exclude<CloudMenuState, { readonly kind: 'absent' }>;

const NEVER = Number.NEGATIVE_INFINITY;
const READ_ACCOUNT: CloudMenuEffect = { kind: 'read-account' };
const RELIST: CloudMenuEffect = { kind: 'relist' };
const PUSH: CloudMenuEffect = { kind: 'push' };
const log = (message: string): CloudMenuEffect => ({ kind: 'log', message });

export function startCloudMenu(hasAccount: boolean): CloudMenuState {
  return {
    kind: hasAccount ? 'unread' : 'absent',
    read: { kind: 'idle', lastAt: NEVER },
    refreshedAt: 0,
  };
}

export function cloudAccountStatus(state: CloudMenuState): CloudAccountStatus {
  return state.kind === 'signed-in' || state.kind === 'signed-out' ? state.kind : 'unknown';
}

const stay: CloudMenuStep = { kind: 'stay' };
const noAccount: CloudMenuStep = { kind: 'refuse', refusal: 'no-account' };
const notReading: CloudMenuStep = { kind: 'refuse', refusal: 'not-reading' };
const staleCheck: CloudMenuStep = { kind: 'refuse', refusal: 'stale-check' };

const moved = (
  state: CloudMenuState,
  next: CloudMenuState,
  effects: readonly CloudMenuEffect[],
): CloudMenuStep =>
  next === state && effects.length === 0 ? stay : { kind: 'move', next, effects };

function requestRead(
  state: CloudMenuState,
  onEvent: boolean,
  now: number,
): { readonly next: CloudMenuState; readonly effects: readonly CloudMenuEffect[] } {
  if (state.kind === 'absent') return { next: state, effects: [] };
  const read = state.read;
  if (read.kind === 'reading')
    return onEvent && !read.again
      ? { next: { ...state, read: { ...read, again: true } }, effects: [] }
      : { next: state, effects: [] };
  if (!onEvent && state.kind !== 'signed-in' && now - read.lastAt < CLOUD_MENU_RETRY_MS)
    return { next: state, effects: [] };
  return {
    next: { ...state, read: { kind: 'reading', since: now, onEvent, again: false } },
    effects: [READ_ACCOUNT],
  };
}

const reachCheckDue = (check: CloudReachCheckState, now: number) =>
  check.kind === 'due' || (check.kind === 'checked' && now - check.at >= CLOUD_MENU_RETRY_MS);

function relistDue(state: CloudMenuState, listed: CloudSnapshot | undefined, now: number) {
  const listedStale = state.kind === 'signed-in' && listed?.reach === 'signed-out';
  const retrySoon =
    listed?.reach === 'unavailable'
      ? listed.retryable
      : listedStale || listed?.reach !== 'signed-out';
  const interval = retrySoon ? CLOUD_MENU_RETRY_MS : CLOUD_MENU_REFRESH_MS;
  return now - Math.max(state.refreshedAt, listed?.listedAt ?? 0) > interval;
}

const opened = (state: CloudMenuState, event: EventOf<'opened'>): CloudMenuStep => {
  const read = requestRead(state, false, event.now);
  let next = read.next;
  const effects = [...read.effects];
  if (next.kind === 'signed-out' && reachCheckDue(next.check, event.now)) {
    const check: CloudReachChecking = { kind: 'checking', since: event.now };
    next = { ...next, check };
    effects.push({ kind: 'check-reach', check });
  }
  if (relistDue(state, event.listed, event.now)) {
    next = { ...next, refreshedAt: event.now };
    effects.push(RELIST);
  }
  return moved(state, next, effects);
};

const accountChanged = (state: WithAccount, event: EventOf<'account-changed'>): CloudMenuStep => {
  const { next, effects } = requestRead(state, true, event.now);
  return moved(state, next, effects);
};

function enteredAccount(status: CloudAccountStatus, unreadable: boolean): CloudMenuAccountState {
  switch (status) {
    case 'signed-in':
      return { kind: 'signed-in' };
    case 'signed-out':
      return { kind: 'signed-out', reach: 'online', check: { kind: 'due' } };
    case 'unknown':
      return { kind: 'unknown', unreadable };
  }
}

function settled(
  state: WithAccount,
  read: Extract<CloudAccountRead, { readonly kind: 'reading' }>,
  outcome: {
    readonly status: CloudAccountStatus;
    readonly unreadable: boolean;
    readonly now: number;
    readonly listedSignedOut: boolean;
  },
  logged: readonly CloudMenuEffect[],
): CloudMenuStep {
  const { status, unreadable, now } = outcome;
  const before = cloudAccountStatus(state);
  const changed = status !== before;
  const account: CloudMenuAccountState =
    changed || state.kind === 'unread' || state.kind === 'unknown'
      ? enteredAccount(status, unreadable)
      : state;
  const effects = [...logged];
  if (changed) effects.push(log(`cloud account changed: ${before} -> ${status}`));
  const relist =
    status === 'signed-in' &&
    (read.onEvent || (changed && (state.kind !== 'unread' || outcome.listedSignedOut)));
  if (relist) effects.push(RELIST);
  if (changed) effects.push(PUSH);
  if (read.again) effects.push(READ_ACCOUNT);
  const next: CloudMenuState = {
    ...account,
    read: read.again
      ? { kind: 'reading', since: now, onEvent: true, again: false }
      : { kind: 'idle', lastAt: read.since },
    refreshedAt: relist ? now : state.refreshedAt,
  };
  return moved(state, next, effects);
}

const accountRead = (state: WithAccount, event: EventOf<'account-read'>): CloudMenuStep =>
  state.read.kind === 'reading'
    ? settled(state, state.read, { ...event, unreadable: false }, [])
    : notReading;

const accountUnreadable = (
  state: WithAccount,
  event: EventOf<'account-unreadable'>,
): CloudMenuStep => {
  if (state.read.kind !== 'reading') return notReading;
  const failing = state.kind === 'unknown' && state.unreadable;
  return settled(
    state,
    state.read,
    { status: 'unknown', unreadable: true, now: event.now, listedSignedOut: false },
    failing ? [] : [log(`cloud account status unreadable: ${event.message}`)],
  );
};

const reachChecked = (
  state: StateOf<'signed-out'>,
  event: EventOf<'reach-checked'>,
): CloudMenuStep => {
  if (state.check !== event.check) return staleCheck;
  const check: CloudReachCheckState = { kind: 'checked', at: event.check.since };
  const reach = event.reach.reachable ? 'online' : 'offline';
  if (reach === state.reach) return moved(state, { ...state, check }, []);
  return moved(state, { ...state, reach, check }, [
    log(
      event.reach.reachable
        ? 'cloud reach while signed out: online'
        : `cloud reach while signed out: offline (${event.reach.host}: ${event.reach.failure})`,
    ),
    PUSH,
  ]);
};

const reachFailure = (event: EventOf<'reach-check-failed'>) =>
  log(`cloud reach check failed: ${event.message}`);

const reachCheckFailed = (
  state: StateOf<'signed-out'>,
  event: EventOf<'reach-check-failed'>,
): CloudMenuStep =>
  state.check === event.check
    ? moved(state, { ...state, check: { kind: 'checked', at: event.check.since } }, [
        reachFailure(event),
      ])
    : staleCheck;

const failedAfterSignedOut = (
  state: CloudMenuState,
  event: EventOf<'reach-check-failed'>,
): CloudMenuStep => moved(state, state, [reachFailure(event)]);

export const CLOUD_MENU_TRANSITIONS: TransitionTable<
  CloudMenuState,
  CloudMenuEvent,
  CloudMenuRefusal,
  CloudMenuEffect
> = {
  opened: {
    absent: opened,
    unread: opened,
    'signed-in': opened,
    'signed-out': opened,
    unknown: opened,
  },
  'account-changed': {
    absent: noAccount,
    unread: accountChanged,
    'signed-in': accountChanged,
    'signed-out': accountChanged,
    unknown: accountChanged,
  },
  'account-read': {
    absent: noAccount,
    unread: accountRead,
    'signed-in': accountRead,
    'signed-out': accountRead,
    unknown: accountRead,
  },
  'account-unreadable': {
    absent: noAccount,
    unread: accountUnreadable,
    'signed-in': accountUnreadable,
    'signed-out': accountUnreadable,
    unknown: accountUnreadable,
  },
  'reach-checked': {
    absent: noAccount,
    unread: stay,
    'signed-in': stay,
    'signed-out': reachChecked,
    unknown: stay,
  },
  'reach-check-failed': {
    absent: noAccount,
    unread: failedAfterSignedOut,
    'signed-in': failedAfterSignedOut,
    'signed-out': reachCheckFailed,
    unknown: failedAfterSignedOut,
  },
};

export function stepCloudMenu(state: CloudMenuState, event: CloudMenuEvent): CloudMenuOutcome {
  return stepTransitionTable(CLOUD_MENU_TRANSITIONS, state, event);
}

export type CloudMenuSnapshot = CloudSnapshot & { readonly accountSignedOut: boolean };

export function cloudMenuView(
  state: CloudMenuState,
  listed: CloudSnapshot | undefined,
): CloudMenuSnapshot | undefined {
  if (listed === undefined) return undefined;
  if (state.kind === 'signed-out')
    return {
      ...listed,
      reach: listed.reach === 'offline' || state.reach === 'offline' ? 'offline' : 'signed-out',
      brains: [],
      accountSignedOut: true,
    };
  if (state.kind === 'signed-in' && listed.reach === 'signed-out')
    return { ...listed, reach: 'unknown', accountSignedOut: false };
  return { ...listed, accountSignedOut: false };
}
