import type {
  OutboxSchedulerEvent,
  OutboxSchedulerEventKind,
  OutboxSchedulerState,
  OutboxSchedulerStateKind,
} from './outbox-scheduler-machine';

export const STATES: Record<OutboxSchedulerStateKind, OutboxSchedulerState> = {
  idle: { kind: 'idle', force: false, restored: true },
  gated: { kind: 'gated', by: 'offline', force: true, restored: false },
  sending: { kind: 'sending', again: false, force: false, restored: false },
  settling: { kind: 'settling', again: false, force: false, restored: false },
  halted: { kind: 'halted' },
};

export const EVENTS: Record<OutboxSchedulerEventKind, OutboxSchedulerEvent> = {
  woken: { kind: 'woken' },
  changed: { kind: 'changed' },
  resumed: { kind: 'resumed' },
  restored: { kind: 'restored' },
  due: { kind: 'due' },
  gated: { kind: 'gated', by: 'account-change' },
  'update-required': { kind: 'update-required' },
  settling: { kind: 'settling' },
  'pass-ended': { kind: 'pass-ended', delay: 2_000 },
  outdated: { kind: 'outdated' },
};
