import {
  stepTransitionTable,
  type TransitionOutcome,
  type TransitionStep,
  type TransitionTable,
} from '../transition-table.ts';

export type NotificationPollState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'polling' }
  | { readonly kind: 'polling-again' }
  | { readonly kind: 'polling-abandoned' }
  | { readonly kind: 'closed' };

export type NotificationPollKind = NotificationPollState['kind'];

export type NotificationPollEvent =
  | { readonly kind: 'subscribed' }
  | { readonly kind: 'emptied' }
  | { readonly kind: 'due' }
  | { readonly kind: 'round-ended' }
  | { readonly kind: 'closed' };

export type NotificationPollEventKind = NotificationPollEvent['kind'];

export type NotificationPollRefusal = 'closed' | 'not-polling';

export type NotificationPollEffect = 'start-round' | 'arm' | 'cancel-timer' | 'abort-round';

export type NotificationPollStep = TransitionStep<
  NotificationPollState,
  NotificationPollRefusal,
  NotificationPollEffect
>;

const stay: NotificationPollStep = { kind: 'stay' };
const move = (
  to: NotificationPollKind,
  ...effects: readonly NotificationPollEffect[]
): NotificationPollStep => ({ kind: 'move', next: { kind: to }, effects });
const notPolling: NotificationPollStep = { kind: 'refuse', refusal: 'not-polling' };

export const NOTIFICATION_POLL_TRANSITIONS: TransitionTable<
  NotificationPollState,
  NotificationPollEvent,
  NotificationPollRefusal,
  NotificationPollEffect
> = {
  subscribed: {
    idle: move('polling', 'start-round'),
    waiting: move('polling', 'cancel-timer', 'start-round'),
    polling: move('polling-again'),
    'polling-again': stay,
    'polling-abandoned': move('polling-again'),
    closed: { kind: 'refuse', refusal: 'closed' },
  },
  emptied: {
    idle: stay,
    waiting: move('idle', 'cancel-timer'),
    polling: move('polling-abandoned', 'abort-round'),
    'polling-again': move('polling-abandoned', 'abort-round'),
    'polling-abandoned': stay,
    closed: stay,
  },
  due: {
    idle: stay,
    waiting: move('polling', 'start-round'),
    polling: stay,
    'polling-again': stay,
    'polling-abandoned': stay,
    closed: stay,
  },
  'round-ended': {
    idle: notPolling,
    waiting: notPolling,
    polling: move('waiting', 'arm'),
    'polling-again': move('polling', 'start-round'),
    'polling-abandoned': move('idle'),
    closed: stay,
  },
  closed: {
    idle: move('closed'),
    waiting: move('closed', 'cancel-timer'),
    polling: move('closed', 'abort-round'),
    'polling-again': move('closed', 'abort-round'),
    'polling-abandoned': move('closed'),
    closed: stay,
  },
};

export const NOTIFICATION_POLL_IDLE: NotificationPollState = Object.freeze({ kind: 'idle' });

export function stepNotificationPoll(
  state: NotificationPollState,
  event: NotificationPollEvent,
): TransitionOutcome<NotificationPollState, NotificationPollRefusal, NotificationPollEffect> {
  return stepTransitionTable(NOTIFICATION_POLL_TRANSITIONS, state, event);
}
