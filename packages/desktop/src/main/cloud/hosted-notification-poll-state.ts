export type HostedNotificationPollState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'polling' }
  | { readonly kind: 'polling-again' }
  | { readonly kind: 'stopped' };

export type HostedNotificationPollKind = HostedNotificationPollState['kind'];

export type HostedNotificationPollEvent = 'start' | 'refresh' | 'due' | 'round-ended' | 'stop';

export type HostedNotificationPollEffect = 'start-round' | 'arm' | 'cancel-timer';

export interface HostedNotificationPollStep {
  readonly next: HostedNotificationPollKind;
  readonly effects: readonly HostedNotificationPollEffect[];
}

const move = (
  next: HostedNotificationPollKind,
  ...effects: readonly HostedNotificationPollEffect[]
): HostedNotificationPollStep => ({ next, effects });

export const HOSTED_NOTIFICATION_POLL_TRANSITIONS = {
  start: {
    idle: move('polling', 'start-round'),
    waiting: move('waiting'),
    polling: move('polling'),
    'polling-again': move('polling-again'),
    stopped: move('stopped'),
  },
  refresh: {
    idle: move('polling', 'start-round'),
    waiting: move('polling', 'cancel-timer', 'start-round'),
    polling: move('polling-again'),
    'polling-again': move('polling-again'),
    stopped: move('stopped'),
  },
  due: {
    idle: move('idle'),
    waiting: move('polling', 'start-round'),
    polling: move('polling'),
    'polling-again': move('polling-again'),
    stopped: move('stopped'),
  },
  'round-ended': {
    idle: move('idle'),
    waiting: move('waiting'),
    polling: move('waiting', 'arm'),
    'polling-again': move('polling', 'start-round'),
    stopped: move('stopped'),
  },
  stop: {
    idle: move('stopped'),
    waiting: move('stopped', 'cancel-timer'),
    polling: move('stopped'),
    'polling-again': move('stopped'),
    stopped: move('stopped'),
  },
} as const satisfies Record<
  HostedNotificationPollEvent,
  Record<HostedNotificationPollKind, HostedNotificationPollStep>
>;

export function stepHostedNotificationPoll(
  state: HostedNotificationPollKind,
  event: HostedNotificationPollEvent,
): HostedNotificationPollStep {
  return HOSTED_NOTIFICATION_POLL_TRANSITIONS[event][state];
}

export type HostedNotificationPollOutcome =
  | { readonly kind: 'no-origin' }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'account-unavailable' }
  | { readonly kind: 'count-unavailable' }
  | { readonly kind: 'counted'; readonly unread: number };

export type HostedNotificationBadge =
  | { readonly kind: 'set'; readonly unread: number }
  | { readonly kind: 'keep' };

export function badgeAfterPoll(outcome: HostedNotificationPollOutcome): HostedNotificationBadge {
  switch (outcome.kind) {
    case 'no-origin':
    case 'signed-out':
      return { kind: 'set', unread: 0 };
    case 'account-unavailable':
    case 'count-unavailable':
      return { kind: 'keep' };
    case 'counted':
      return { kind: 'set', unread: outcome.unread };
    default:
      return outcome satisfies never;
  }
}
