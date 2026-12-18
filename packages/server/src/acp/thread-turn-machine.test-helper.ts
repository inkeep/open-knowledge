import type { SteerMessage } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ThreadTurnEvent,
  ThreadTurnEventKind,
  ThreadTurnState,
  ThreadTurnStateKind,
  TurnRequestId,
  TurnStop,
} from './thread-turn-machine.ts';

export const request = (id: number): TurnRequestId => id as TurnRequestId;
export const PROMPT = request(1);
export const JOINING = request(2);
export const STARTING = request(9);
export const END_TURN: TurnStop = { kind: 'stopped', stopReason: 'end_turn' };

const live = { startedAt: 1_000, open: new Set([PROMPT]), stop: null };

const parked: SteerMessage = { content: 'do this instead', ts: 2_000 };
export const replacement: SteerMessage = { content: 'no, this', ts: 3_000 };

export const STATES: Record<ThreadTurnStateKind, ThreadTurnState> = {
  idle: { kind: 'idle' },
  running: { kind: 'running', ...live },
  stalled: { kind: 'stalled', ...live, silentSince: 1_500 },
  cancelling: { kind: 'cancelling', ...live },
  steering: { kind: 'steering', ...live, steer: parked },
  'unwatched-cancel-sent': { kind: 'unwatched-cancel-sent', ...live },
  'agent-gone': { kind: 'agent-gone', ...live },
};

export const EVENTS: Record<ThreadTurnEventKind, ThreadTurnEvent> = {
  started: { kind: 'started', at: 5_000, request: STARTING },
  joined: { kind: 'joined', request: JOINING },
  settled: { kind: 'settled', request: PROMPT, stop: END_TURN },
  activity: { kind: 'activity' },
  silent: { kind: 'silent', since: 4_000 },
  stop: { kind: 'stop' },
  steer: { kind: 'steer', steer: replacement },
  'steer-stalled': { kind: 'steer-stalled' },
  unwatched: { kind: 'unwatched' },
  watched: { kind: 'watched' },
  'agent-lost': { kind: 'agent-lost' },
  abandoned: { kind: 'abandoned' },
};
