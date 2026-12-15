import { describe, expect, test } from 'vitest';
import {
  stepThreadStatus,
  THREAD_STATUS_TRANSITIONS,
  type ThreadStatusEvent,
  type ThreadStatusState,
  threadStatusEventFor,
} from './thread-status-machine.ts';

const STATES: readonly ThreadStatusState[] = ['open', 'resolved'];
const EVENTS: readonly ThreadStatusEvent[] = ['resolve', 'reopen'];

describe('the thread status machine', () => {
  test('resolving an open thread and reopening a resolved one move it', () => {
    expect(stepThreadStatus('open', 'resolve')).toEqual({ kind: 'move', to: 'resolved' });
    expect(stepThreadStatus('resolved', 'reopen')).toEqual({ kind: 'move', to: 'open' });
  });

  test('asking for the status a thread already has leaves it where it is', () => {
    expect(stepThreadStatus('resolved', 'resolve')).toEqual({ kind: 'stay' });
    expect(stepThreadStatus('open', 'reopen')).toEqual({ kind: 'stay' });
  });

  test('every event from every state either stays or lands on the status the event names', () => {
    const walked = EVENTS.flatMap((event) =>
      STATES.map((state) => [event, state, THREAD_STATUS_TRANSITIONS[event][state]] as const),
    );
    expect(walked).toHaveLength(4);
    for (const [event, state, step] of walked) {
      const named = event === 'resolve' ? 'resolved' : 'open';
      if (step.kind === 'move') {
        expect(step.to).toBe(named);
        expect(state).not.toBe(named);
      } else expect(state).toBe(named);
    }
  });

  test('a requested status maps to the event that asks for it', () => {
    expect(threadStatusEventFor('resolved')).toBe('resolve');
    expect(threadStatusEventFor('open')).toBe('reopen');
  });
});
