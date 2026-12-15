import type { HostSnapshot } from '@inkeep/openknowledge-core/agent-registry';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';

export const CONNECTIONS_READ_DEADLINE_MS = 20_000;

export type ConnectionsAccess = 'manage' | 'unavailable' | 'dev-build';

export type ConnectionsReadFailure = 'unreachable' | 'no-facts' | 'timed-out';

export type ConnectionsRead =
  | {
      readonly kind: 'checking';
      readonly attempt: number;
      readonly snapshot: HostSnapshot | null;
      readonly after: ConnectionsReadFailure | null;
    }
  | { readonly kind: 'ready'; readonly attempt: number; readonly snapshot: HostSnapshot }
  | {
      readonly kind: 'failed';
      readonly attempt: number;
      readonly failure: ConnectionsReadFailure;
      readonly snapshot: HostSnapshot | null;
    };

export interface ConnectionsReadState {
  readonly read: ConnectionsRead;
  readonly access: ConnectionsAccess;
}

export type ConnectionsAnswer = Pick<
  ApplyAgentConnectionsResult,
  'snapshot' | 'unavailable' | 'devBuild'
>;

export type ConnectionsReadEvent =
  | { readonly kind: 'retry-requested' }
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'read-answered'; readonly attempt: number; readonly answer: ConnectionsAnswer }
  | { readonly kind: 'read-threw'; readonly attempt: number }
  | { readonly kind: 'deadline-passed'; readonly attempt: number }
  | { readonly kind: 'change-answered'; readonly answer: ConnectionsAnswer };

export type ConnectionsReadNotice = 'failed' | 'retrying';

export const FIRST_CONNECTIONS_READ: ConnectionsReadState = {
  read: { kind: 'checking', attempt: 1, snapshot: null, after: null },
  access: 'manage',
};

export function snapshotHasFacts(snapshot: HostSnapshot): boolean {
  return Object.values(snapshot.probes.satisfiers).some(
    (probe) => probe !== undefined && probe.state !== 'unprobed',
  );
}

export function connectionsAccessOf(answer: ConnectionsAnswer): ConnectionsAccess {
  if (answer.unavailable !== true) return 'manage';
  return answer.devBuild === true ? 'dev-build' : 'unavailable';
}

function settled(
  attempt: number,
  snapshot: HostSnapshot | null,
  kept: HostSnapshot | null,
): ConnectionsRead {
  if (snapshot !== null && snapshotHasFacts(snapshot)) return { kind: 'ready', attempt, snapshot };
  return snapshot === null
    ? { kind: 'failed', attempt, failure: 'unreachable', snapshot: kept }
    : { kind: 'failed', attempt, failure: 'no-facts', snapshot };
}

function nextAttempt(read: ConnectionsRead): ConnectionsRead {
  return {
    kind: 'checking',
    attempt: read.attempt + 1,
    snapshot: read.snapshot,
    after: read.kind === 'checking' ? read.after : read.kind === 'failed' ? read.failure : null,
  };
}

function awaitingAnswer(read: ConnectionsRead, attempt: number): boolean {
  return (
    read.attempt === attempt &&
    (read.kind === 'checking' || (read.kind === 'failed' && read.failure === 'timed-out'))
  );
}

export function transitionConnectionsRead(
  state: ConnectionsReadState,
  event: ConnectionsReadEvent,
): ConnectionsReadState {
  const { read } = state;
  switch (event.kind) {
    case 'retry-requested':
      return read.kind === 'checking' ? state : { ...state, read: nextAttempt(read) };
    case 'invalidated':
      return { ...state, read: nextAttempt(read) };
    case 'read-answered':
      return awaitingAnswer(read, event.attempt)
        ? {
            read: settled(read.attempt, event.answer.snapshot, read.snapshot),
            access: connectionsAccessOf(event.answer),
          }
        : state;
    case 'read-threw':
      return awaitingAnswer(read, event.attempt)
        ? {
            ...state,
            read: {
              kind: 'failed',
              attempt: read.attempt,
              failure: 'unreachable',
              snapshot: read.snapshot,
            },
          }
        : state;
    case 'deadline-passed':
      return read.kind === 'checking' && read.attempt === event.attempt
        ? {
            ...state,
            read: {
              kind: 'failed',
              attempt: read.attempt,
              failure: 'timed-out',
              snapshot: read.snapshot,
            },
          }
        : state;
    case 'change-answered': {
      const answered = connectionsAccessOf(event.answer);
      const access = answered === 'manage' ? state.access : answered;
      if (event.answer.snapshot === null)
        return access === state.access ? state : { ...state, access };
      return { read: settled(read.attempt + 1, event.answer.snapshot, read.snapshot), access };
    }
  }
}

export function connectionsReadAwaiting(read: ConnectionsRead): number | null {
  return awaitingAnswer(read, read.attempt) ? read.attempt : null;
}

export function connectionsReadFailure(read: ConnectionsRead): ConnectionsReadFailure | null {
  if (read.kind === 'failed') return read.failure;
  return read.kind === 'checking' ? read.after : null;
}

export function connectionsReadNotice(read: ConnectionsRead): ConnectionsReadNotice | null {
  if (read.kind === 'failed') return 'failed';
  return read.kind === 'checking' && read.after !== null ? 'retrying' : null;
}
