import {
  type PermissionResolutionReason,
  permissionRequestExpired,
  type ThreadEvent,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentSessionBannerState } from '@/lib/desktop-bridge-types';

export interface AgentSessionSignals {
  readonly pending: ReadonlyMap<string, number>;
  readonly expiredThisTurn: boolean;
  readonly endedByPerson: boolean;
  readonly stoppedWaiting: boolean;
}

export type AgentSessionBannerChange =
  | { readonly kind: 'raise'; readonly state: OkAgentSessionBannerState }
  | { readonly kind: 'withdraw' };

interface AgentSessionStep {
  readonly signals: AgentSessionSignals;
  readonly banner: AgentSessionBannerChange | null;
}

const NO_REQUESTS: ReadonlyMap<string, number> = new Map();

export const INITIAL_AGENT_SESSION_SIGNALS: AgentSessionSignals = {
  pending: NO_REQUESTS,
  expiredThisTurn: false,
  endedByPerson: false,
  stoppedWaiting: false,
};

const WITHDRAW: AgentSessionBannerChange = { kind: 'withdraw' };

function raise(state: OkAgentSessionBannerState): AgentSessionBannerChange {
  return { kind: 'raise', state };
}

type PermissionResolved = Extract<ThreadEvent, { kind: 'permission_resolved' }>;

function personEndedTurn(reason: PermissionResolutionReason, auto: boolean): boolean {
  switch (reason) {
    case 'steered':
    case 'closed':
      return true;
    case 'cancelled':
      return auto;
    case 'timeout':
    case 'exited':
      return false;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

function personResolved(event: PermissionResolved): boolean {
  if (event.reason === undefined) return event.optionId !== null && !event.auto;
  return event.reason === 'cancelled' || event.reason === 'steered' || event.reason === 'closed';
}

function resolvePermission(
  signals: AgentSessionSignals,
  event: PermissionResolved,
): AgentSessionStep {
  const requestedAt = signals.pending.get(event.requestId);
  if (requestedAt === undefined) return { signals, banner: null };
  const pending = new Map(signals.pending);
  pending.delete(event.requestId);
  const expired = permissionRequestExpired({ ts: requestedAt }, event);
  const next: AgentSessionSignals = {
    pending,
    expiredThisTurn: signals.expiredThisTurn || expired,
    endedByPerson:
      signals.endedByPerson ||
      (event.reason !== undefined && personEndedTurn(event.reason, event.auto)),
    stoppedWaiting: expired || (!personResolved(event) && signals.stoppedWaiting),
  };
  if (pending.size > 0) return { signals: next, banner: null };
  return { signals: next, banner: expired ? raise('stopped-waiting') : WITHDRAW };
}

function turnEndBanner(
  signals: AgentSessionSignals,
  stopReason: Extract<ThreadEvent, { kind: 'turn_ended' }>['stopReason'],
): AgentSessionBannerChange | null {
  if (signals.endedByPerson) return null;
  if (signals.expiredThisTurn) return raise('stopped-unanswered');
  if (stopReason === 'cancelled') return null;
  return raise('finished');
}

function failed(event: Extract<ThreadEvent, { kind: 'status' }>): boolean {
  return event.status === 'error' || (event.status === 'exited' && event.failure !== undefined);
}

function stepAgentSession(signals: AgentSessionSignals, event: ThreadEvent): AgentSessionStep {
  switch (event.kind) {
    case 'permission_request': {
      const pending = new Map(signals.pending);
      pending.set(event.requestId, event.ts);
      return { signals: { ...signals, pending }, banner: raise('needs-input') };
    }
    case 'permission_resolved':
      return resolvePermission(signals, event);
    case 'turn_started':
      return {
        signals: { ...signals, expiredThisTurn: false, endedByPerson: false },
        banner: null,
      };
    case 'turn_ended':
      return {
        signals: { ...signals, pending: NO_REQUESTS },
        banner: turnEndBanner(signals, event.stopReason),
      };
    case 'user_message':
      return { signals: { ...signals, stoppedWaiting: false }, banner: null };
    case 'status':
      return failed(event)
        ? { signals: { ...signals, pending: NO_REQUESTS }, banner: raise('failed') }
        : { signals, banner: null };
    default:
      return { signals, banner: null };
  }
}

export function agentSessionStoppedWaiting(signals: AgentSessionSignals): boolean {
  return signals.stoppedWaiting && signals.pending.size === 0;
}

export class AgentSessionSignalTracker {
  private origin: ThreadEvent | undefined;
  private consumed = 0;
  private current = INITIAL_AGENT_SESSION_SIGNALS;

  sync(
    events: readonly ThreadEvent[],
    onBanner?: (index: number, change: AgentSessionBannerChange) => void,
  ): AgentSessionSignals {
    if (this.consumed > 0 && events[0] !== this.origin) {
      this.consumed = 0;
      this.current = INITIAL_AGENT_SESSION_SIGNALS;
    }
    this.origin = events[0];
    const from = this.consumed;
    for (const [offset, event] of events.slice(from).entries()) {
      const step = stepAgentSession(this.current, event);
      this.current = step.signals;
      if (step.banner !== null) onBanner?.(from + offset, step.banner);
    }
    this.consumed = events.length;
    return this.current;
  }
}
