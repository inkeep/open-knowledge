import { describe, expect, test } from 'vitest';
import {
  FIRST_MESSAGE_UNSEEN,
  type FirstMessageState,
  firstMessageSettledBy,
  firstMessageState,
  firstMessageWaiting,
  nextFirstMessageState,
} from './first-message.ts';
import type { ThreadEvent, ThreadStatus } from './thread-protocol.ts';

const status = (next: ThreadStatus): ThreadEvent => ({ kind: 'status', status: next, ts: 1 });
const shown: ThreadEvent = {
  kind: 'user_message',
  content: 'Summarize the notes',
  beforeReady: true,
  ts: 2,
};
const echoed: ThreadEvent = { kind: 'user_message', content: 'Summarize the notes', ts: 2 };
const turn: ThreadEvent = { kind: 'turn_started', ts: 3 };
const ended: ThreadEvent = { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 };

const pending = (seq: number | null): FirstMessageState => ({ fate: 'pending', seq });
const sent = (seq: number): FirstMessageState => ({ fate: 'sent', seq });
const unsent = (seq: number | null): FirstMessageState => ({ fate: 'unsent', seq });

describe('the fate of the first message of a chat', () => {
  test.each<[string, readonly ThreadEvent[], FirstMessageState]>([
    ['a chat with no events yet', [], pending(null)],
    ['a chat still starting', [status('installing'), status('spawning')], pending(null)],
    ['a message the host shows before ready', [status('spawning'), shown], pending(1)],
    [
      'that message once its turn started',
      [status('spawning'), shown, status('ready'), turn],
      sent(1),
    ],
    [
      'that message after its turn started and the agent stopped',
      [shown, status('ready'), turn, ended, status('exited')],
      sent(0),
    ],
    [
      'that message when the start stops at exited first',
      [status('spawning'), shown, status('exited')],
      unsent(1),
    ],
    ['a message the host echoed as it sent it', [status('ready'), echoed], sent(1)],
    [
      'that echoed message, whatever happens after',
      [status('ready'), echoed, status('auth_required')],
      sent(1),
    ],
    ['a start that stops before any message', [status('spawning'), status('exited')], unsent(null)],
    [
      'a start that stops, then a message from the input after a sign-in',
      [status('auth_required'), status('ready'), echoed],
      unsent(null),
    ],
    ['a turn with no message the host showed', [turn], pending(null)],
    [
      'a message shown before ready after an earlier message settled',
      [echoed, turn, ended, status('exited'), shown],
      pending(4),
    ],
  ])('%s', (_case, events, expected) => {
    expect(firstMessageState(events)).toEqual(expected);
  });

  test('counts positions from the sequence number of the first event given', () => {
    expect(firstMessageState([status('ready'), shown], 10)).toEqual(pending(11));
  });

  test('one step at a time gives what the whole sequence gives', () => {
    const events = [status('spawning'), shown, status('ready'), turn, ended];
    const stepped = events.reduce(
      (state, event, seq) => nextFirstMessageState(state, event, seq),
      FIRST_MESSAGE_UNSEEN,
    );
    expect(stepped).toEqual(firstMessageState(events));
  });
});

describe('what a step did to the first message', () => {
  test.each<
    [string, FirstMessageState, FirstMessageState, ReturnType<typeof firstMessageSettledBy>]
  >([
    ['a shown message whose turn started', pending(2), sent(2), { fate: 'sent', seq: 2 }],
    ['a shown message the start dropped', pending(2), unsent(2), { fate: 'unsent', seq: 2 }],
    ['a shown message still waiting', pending(2), pending(2), null],
    ['a stop before any shown message', pending(null), unsent(null), null],
    ['an echoed message with nothing shown before it', pending(null), sent(5), null],
    ['a message already settled', sent(2), sent(2), null],
    ['a new shown message after a settled one', unsent(2), pending(6), null],
  ])('%s', (_case, before, after, expected) => {
    expect(firstMessageSettledBy(before, after)).toEqual(expected);
  });

  test.each<[string, FirstMessageState, boolean]>([
    ['a shown message waits for its turn', pending(2), true],
    ['nothing shown yet', pending(null), false],
    ['a sent message', sent(2), false],
    ['an unsent message', unsent(2), false],
  ])('%s', (_case, state, expected) => {
    expect(firstMessageWaiting(state)).toBe(expected);
  });
});
