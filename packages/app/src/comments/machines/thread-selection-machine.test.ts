import { describe, expect, test } from 'vitest';
import {
  activeThreadOf,
  cardFocusRequestOf,
  linkedCommentOf,
  stepThreadSelection,
  THREAD_SELECTION_CLOSED,
  THREAD_SELECTION_TRANSITIONS,
  type ThreadSelectionEvent,
  type ThreadSelectionEventKind,
  type ThreadSelectionState,
  type ThreadSelectionStateKind,
  threadLeftEvents,
  threadToggle,
} from './thread-selection-machine';
import { EVENTS, REQUEST, STATES } from './thread-selection-machine.test-helper';

const LINKED = { threadId: 'linked', messageId: 'linked-reply', until: 9_000 };

const EXPECTED: Record<
  ThreadSelectionEventKind,
  Record<ThreadSelectionStateKind, ThreadSelectionState | 'stay'>
> = {
  opened: {
    closed: {
      kind: 'open',
      threadId: 'next',
      pointer: { hover: 'hovered', focus: null },
      focusRequest: null,
    },
    open: {
      kind: 'open',
      threadId: 'next',
      pointer: { hover: null, focus: 'focused' },
      focusRequest: null,
    },
  },
  closed: {
    closed: 'stay',
    open: { kind: 'closed', pointer: { hover: null, focus: 'focused' }, focusRequest: REQUEST },
  },
  left: {
    closed: 'stay',
    open: { kind: 'closed', pointer: { hover: null, focus: 'focused' }, focusRequest: null },
  },
  reset: {
    closed: THREAD_SELECTION_CLOSED,
    open: THREAD_SELECTION_CLOSED,
  },
  pointed: {
    closed: {
      kind: 'closed',
      pointer: { hover: 'hovered', focus: 'pointed' },
      focusRequest: REQUEST,
    },
    open: {
      kind: 'open',
      threadId: 'opened',
      pointer: { hover: null, focus: 'pointed' },
      focusRequest: REQUEST,
    },
  },
  released: {
    closed: { kind: 'closed', pointer: { hover: null, focus: null }, focusRequest: REQUEST },
    open: {
      kind: 'open',
      threadId: 'opened',
      pointer: { hover: null, focus: 'focused' },
      focusRequest: REQUEST,
    },
  },
  'focus-requested': {
    closed: { kind: 'closed', pointer: { hover: 'hovered', focus: null }, focusRequest: LINKED },
    open: {
      kind: 'open',
      threadId: 'opened',
      pointer: { hover: null, focus: 'focused' },
      focusRequest: LINKED,
    },
  },
  'focus-taken': {
    closed: { kind: 'closed', pointer: { hover: 'hovered', focus: null }, focusRequest: null },
    open: {
      kind: 'open',
      threadId: 'opened',
      pointer: { hover: null, focus: 'focused' },
      focusRequest: null,
    },
  },
  'focus-dropped': {
    closed: { kind: 'closed', pointer: { hover: 'hovered', focus: null }, focusRequest: REQUEST },
    open: {
      kind: 'open',
      threadId: 'opened',
      pointer: { hover: null, focus: 'focused' },
      focusRequest: REQUEST,
    },
  },
};

function run(events: readonly ThreadSelectionEvent[]): ThreadSelectionState {
  return events.reduce<ThreadSelectionState>(
    (state, event) => stepThreadSelection(state, event).next,
    THREAD_SELECTION_CLOSED,
  );
}

describe('thread selection machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(THREAD_SELECTION_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(THREAD_SELECTION_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadSelectionEventKind,
    Record<ThreadSelectionStateKind, ThreadSelectionState | 'stay'>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ThreadSelectionStateKind,
      ThreadSelectionState | 'stay',
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepThreadSelection(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'stay') {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        expect(step).toEqual({ kind: 'move', to: next.kind });
      });
    }
  }

  test('the pointer answers before the open thread, hover before focus', () => {
    expect(activeThreadOf(run([{ kind: 'opened', threadId: 'open' }]))).toBe('open');
    expect(
      activeThreadOf(
        run([
          { kind: 'opened', threadId: 'open' },
          { kind: 'pointed', source: 'focus', threadId: 'focused' },
        ]),
      ),
    ).toBe('focused');
    expect(
      activeThreadOf(
        run([
          { kind: 'opened', threadId: 'open' },
          { kind: 'pointed', source: 'focus', threadId: 'focused' },
          { kind: 'pointed', source: 'hover', threadId: 'hovered' },
        ]),
      ),
    ).toBe('hovered');
  });

  test('leaving the hovered card hands the answer back to the focused card, not the open one', () => {
    const state = run([
      { kind: 'opened', threadId: 'open' },
      { kind: 'pointed', source: 'focus', threadId: 'focused' },
      { kind: 'pointed', source: 'hover', threadId: 'hovered' },
      { kind: 'released', source: 'hover', threadId: 'hovered' },
    ]);

    expect(activeThreadOf(state)).toBe('focused');
  });

  test('a stale release from a card the pointer already left keeps the newer one', () => {
    const state = run([
      { kind: 'pointed', source: 'hover', threadId: 'a' },
      { kind: 'pointed', source: 'hover', threadId: 'b' },
      { kind: 'released', source: 'hover', threadId: 'a' },
      { kind: 'released', source: 'focus', threadId: 'b' },
    ]);

    expect(activeThreadOf(state)).toBe('b');
  });

  test('one toggle rule: the open thread closes, any other thread opens', () => {
    expect(threadToggle('a', 'a')).toBe('close');
    expect(threadToggle('a', 'b')).toBe('open');
    expect(threadToggle(null, 'b')).toBe('open');
  });

  test('a card focus request is honoured once, before its deadline, for the thread it names', () => {
    const requested = run([
      { kind: 'focus-requested', threadId: 't1', messageId: null, until: 1_000 },
    ]);

    expect(cardFocusRequestOf(requested, 1_000)).toBe('t1');
    expect(cardFocusRequestOf(requested, 1_001)).toBeNull();
    const opened = stepThreadSelection(requested, { kind: 'opened', threadId: 't1' }).next;
    expect(cardFocusRequestOf(opened, 500)).toBe('t1');
    const taken = stepThreadSelection(opened, { kind: 'focus-taken', threadId: 't1' }).next;
    expect(cardFocusRequestOf(taken, 500)).toBeNull();
  });

  test('a link names its reply until its deadline, and until the card shows once the card took it', () => {
    const requested = run([
      { kind: 'focus-requested', threadId: 't1', messageId: 'm2', until: 1_000 },
      { kind: 'opened', threadId: 't1' },
    ]);

    expect(linkedCommentOf(requested, 't1', 1_000)?.messageId).toBe('m2');
    expect(linkedCommentOf(requested, 't1', 1_001)).toBeNull();
    expect(linkedCommentOf(requested, 't2', 500)).toBeNull();
    const awaitingDisplay = stepThreadSelection(requested, {
      kind: 'focus-taken',
      threadId: 't1',
      waitForDisplay: true,
    }).next;
    expect(linkedCommentOf(awaitingDisplay, 't1', 1_001)?.messageId).toBe('m2');
  });

  test('opening another thread drops a card focus request that was never taken', () => {
    const state = run([
      { kind: 'focus-requested', threadId: 't1', messageId: null, until: 1_000 },
      { kind: 'opened', threadId: 't2' },
    ]);

    expect(cardFocusRequestOf(state, 0)).toBeNull();
    expect(cardFocusRequestOf(STATES.open, REQUEST.until)).toBe(REQUEST.threadId);
  });

  test('a thread that leaves the list releases its pointer slots and closes only when it is open', () => {
    const open = run([
      { kind: 'opened', threadId: 'gone' },
      { kind: 'pointed', source: 'hover', threadId: 'gone' },
      { kind: 'pointed', source: 'focus', threadId: 'gone' },
    ]);
    const afterGone = threadLeftEvents(open, 'gone').reduce(
      (state, event) => stepThreadSelection(state, event).next,
      open,
    );
    expect(afterGone).toEqual({ ...THREAD_SELECTION_CLOSED, focusRequest: null });

    const other = run([
      { kind: 'opened', threadId: 'kept' },
      { kind: 'focus-requested', threadId: 'gone', messageId: null, until: 1_000 },
    ]);
    expect(threadLeftEvents(other, 'gone').map((event) => event.kind)).toEqual([
      'released',
      'released',
      'focus-dropped',
    ]);
    const afterOther = threadLeftEvents(other, 'gone').reduce(
      (state, event) => stepThreadSelection(state, event).next,
      other,
    );
    expect(afterOther).toMatchObject({ kind: 'open', threadId: 'kept', focusRequest: null });
  });
});
