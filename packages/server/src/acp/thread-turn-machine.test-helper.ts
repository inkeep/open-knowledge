import type { SteerMessage } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ThreadTurnEvent,
  ThreadTurnEventKind,
  ThreadTurnState,
  ThreadTurnStateKind,
} from './thread-turn-machine.ts';

const parked: SteerMessage = { content: 'do this instead', ts: 2_000 };
export const replacement: SteerMessage = { content: 'no, this', ts: 3_000 };

export const STATES: Record<ThreadTurnStateKind, ThreadTurnState> = {
  idle: { kind: 'idle' },
  running: { kind: 'running', startedAt: 1_000 },
  stalled: { kind: 'stalled', startedAt: 1_000, silentSince: 1_500 },
  cancelling: { kind: 'cancelling', startedAt: 1_000 },
  steering: { kind: 'steering', startedAt: 1_000, steer: parked },
  'unwatched-cancel-sent': { kind: 'unwatched-cancel-sent', startedAt: 1_000 },
  'agent-gone': { kind: 'agent-gone', startedAt: 1_000 },
};

export const EVENTS: Record<ThreadTurnEventKind, ThreadTurnEvent> = {
  started: { kind: 'started', at: 5_000 },
  activity: { kind: 'activity' },
  silent: { kind: 'silent', since: 4_000 },
  stop: { kind: 'stop' },
  steer: { kind: 'steer', steer: replacement },
  'steer-stalled': { kind: 'steer-stalled' },
  unwatched: { kind: 'unwatched' },
  watched: { kind: 'watched' },
  'agent-lost': { kind: 'agent-lost' },
  ended: { kind: 'ended' },
  abandoned: { kind: 'abandoned' },
};
