import { describe, expect, test } from 'vitest';
import {
  badgeAfterPoll,
  type HostedNotificationPollEffect,
  type HostedNotificationPollEvent,
  type HostedNotificationPollKind,
  type HostedNotificationPollOutcome,
  stepHostedNotificationPoll,
} from './hosted-notification-poll-state.ts';

const TABLE: readonly (readonly [
  HostedNotificationPollKind,
  HostedNotificationPollEvent,
  HostedNotificationPollKind,
  readonly HostedNotificationPollEffect[],
])[] = [
  ['idle', 'start', 'polling', ['start-round']],
  ['idle', 'refresh', 'polling', ['start-round']],
  ['idle', 'due', 'idle', []],
  ['idle', 'round-ended', 'idle', []],
  ['idle', 'stop', 'stopped', []],
  ['waiting', 'start', 'waiting', []],
  ['waiting', 'refresh', 'polling', ['cancel-timer', 'start-round']],
  ['waiting', 'due', 'polling', ['start-round']],
  ['waiting', 'round-ended', 'waiting', []],
  ['waiting', 'stop', 'stopped', ['cancel-timer']],
  ['polling', 'start', 'polling', []],
  ['polling', 'refresh', 'polling-again', []],
  ['polling', 'due', 'polling', []],
  ['polling', 'round-ended', 'waiting', ['arm']],
  ['polling', 'stop', 'stopped', []],
  ['polling-again', 'start', 'polling-again', []],
  ['polling-again', 'refresh', 'polling-again', []],
  ['polling-again', 'due', 'polling-again', []],
  ['polling-again', 'round-ended', 'polling', ['start-round']],
  ['polling-again', 'stop', 'stopped', []],
  ['stopped', 'start', 'stopped', []],
  ['stopped', 'refresh', 'stopped', []],
  ['stopped', 'due', 'stopped', []],
  ['stopped', 'round-ended', 'stopped', []],
  ['stopped', 'stop', 'stopped', []],
];

describe('the hosted notification poll lifecycle', () => {
  test.each(TABLE)('%s on %s moves to %s with %j', (from, event, next, effects) => {
    expect(stepHostedNotificationPoll(from, event)).toEqual({ next, effects });
  });
});

describe('the badge after a poll', () => {
  test.each([
    [{ kind: 'no-origin' }, { kind: 'set', unread: 0 }],
    [{ kind: 'signed-out' }, { kind: 'set', unread: 0 }],
    [{ kind: 'account-unavailable' }, { kind: 'keep' }],
    [{ kind: 'count-unavailable' }, { kind: 'keep' }],
    [
      { kind: 'counted', unread: 0 },
      { kind: 'set', unread: 0 },
    ],
    [
      { kind: 'counted', unread: 7 },
      { kind: 'set', unread: 7 },
    ],
  ] as const satisfies readonly (readonly [HostedNotificationPollOutcome, unknown])[])(
    '%j leaves the badge %j',
    (outcome, badge) => {
      expect(badgeAfterPoll(outcome)).toEqual(badge);
    },
  );
});
