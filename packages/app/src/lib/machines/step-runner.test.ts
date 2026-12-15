import { describe, expect, test, vi } from 'vitest';
import { type RunnerStep, type SteppedMachine, StepRunner } from './step-runner';
import type { TransitionTracker } from './transition-tracker';

type DoorState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'open'; readonly by: string }
  | { readonly kind: 'locked' };
type DoorEvent =
  | { readonly kind: 'push'; readonly by: string }
  | { readonly kind: 'shut' }
  | { readonly kind: 'lock' };
type DoorRefusal = 'locked' | 'open';
type DoorLabel = DoorState['kind'];

const CLOSED: DoorState = Object.freeze({ kind: 'closed' });
const LOCKED: DoorState = Object.freeze({ kind: 'locked' });
const MOVE: RunnerStep<DoorRefusal> = { kind: 'move' };
const STAY: RunnerStep<DoorRefusal> = { kind: 'stay' };

const DOOR: SteppedMachine<DoorState, DoorEvent, DoorRefusal, DoorLabel> = {
  initial: CLOSED,
  label: (state) => state.kind,
  step: (state, event) => {
    switch (event.kind) {
      case 'push':
        if (state.kind === 'locked')
          return { step: { kind: 'refuse', refusal: 'locked' }, next: state };
        return state.kind === 'open'
          ? { step: STAY, next: state }
          : { step: MOVE, next: { kind: 'open', by: event.by } };
      case 'shut':
        return state.kind === 'open' ? { step: MOVE, next: CLOSED } : { step: STAY, next: state };
      case 'lock':
        if (state.kind === 'open')
          return { step: { kind: 'refuse', refusal: 'open' }, next: state };
        return state.kind === 'locked' ? { step: STAY, next: state } : { step: MOVE, next: LOCKED };
      default:
        return event satisfies never;
    }
  },
};

class DerivedDoor extends StepRunner<DoorState, DoorEvent, DoorRefusal, DoorLabel> {
  sendFrom(from: DoorState, event: DoorEvent): DoorState | null {
    return this.stepFrom(from, event);
  }
}

const FRESH_STAYS: SteppedMachine<DoorState, DoorEvent, DoorRefusal, DoorLabel> = {
  ...DOOR,
  step: (state, event) => {
    const stepped = DOOR.step(state, event);
    return stepped.step.kind === 'stay'
      ? { step: stepped.step, next: { ...stepped.next } }
      : stepped;
  },
};

function door(
  onEnter?: (next: DoorState, event: DoorEvent) => void,
  machine: SteppedMachine<DoorState, DoorEvent, DoorRefusal, DoorLabel> = DOOR,
) {
  const calls: string[] = [];
  const tracker: TransitionTracker<DoorLabel, DoorEvent['kind'], DoorRefusal> = {
    enter: (to, trigger) => calls.push(`enter ${to} on ${trigger}`),
    refused: (trigger, refusal) => calls.push(`refused ${trigger}: ${refusal}`),
  };
  const tracking: string[] = [];
  const runner = new DerivedDoor(
    machine,
    (initial) => {
      tracking.push(initial);
      return tracker;
    },
    onEnter,
  );
  const heard = vi.fn(() => calls.push(`heard ${runner.snapshot().kind}`));
  runner.subscribe(heard);
  return { runner, calls, heard, tracking };
}

describe('step runner', () => {
  test("the tracker starts from the label of the machine's initial state", () => {
    expect(door().tracking).toEqual(['closed']);
  });

  test('a move is stored, tracked, entered and then told to subscribers, and answers the new state', () => {
    const { runner, calls } = door((next) => calls.push(`entered ${next.kind}`));

    const opened = runner.send({ kind: 'push', by: 'ana' });

    expect(opened).toEqual({ kind: 'open', by: 'ana' });
    expect(runner.snapshot()).toBe(opened);
    expect(calls).toEqual(['enter open on push', 'entered open', 'heard open']);
  });

  test('a refusal answers null, is tracked by name, and leaves state and subscribers alone', () => {
    const { runner, calls, heard } = door();
    runner.send({ kind: 'lock' });
    calls.length = 0;
    heard.mockClear();

    expect(runner.send({ kind: 'push', by: 'ana' })).toBeNull();
    expect(runner.snapshot()).toBe(LOCKED);
    expect(calls).toEqual(['refused push: locked']);
    expect(heard).not.toHaveBeenCalled();
  });

  test('a stay answers the current state without tracking or telling anyone', () => {
    const { runner, calls } = door();
    runner.send({ kind: 'push', by: 'ana' });
    const opened = runner.snapshot();
    calls.length = 0;

    expect(runner.send({ kind: 'push', by: 'ben' })).toBe(opened);
    expect(calls).toEqual([]);
  });

  test('a stay from a derived state other than the stored one is stored and announced', () => {
    const { runner, calls } = door();
    const derived: DoorState = { kind: 'open', by: 'ana' };

    expect(runner.sendFrom(derived, { kind: 'push', by: 'ben' })).toBe(derived);
    expect(runner.snapshot()).toBe(derived);
    expect(calls).toEqual(['enter open on push', 'heard open']);

    calls.length = 0;
    expect(runner.sendFrom(derived, { kind: 'lock' })).toBeNull();
    expect(calls).toEqual(['refused lock: open']);
  });

  test('a move is stored and announced even when it lands on the stored object', () => {
    const { runner, calls } = door();

    expect(runner.sendFrom({ kind: 'open', by: 'ana' }, { kind: 'shut' })).toBe(CLOSED);
    expect(runner.snapshot()).toBe(CLOSED);
    expect(calls).toEqual(['enter closed on shut', 'heard closed']);
  });

  test('a stay from the stored state keeps it even when the machine builds a fresh copy', () => {
    const { runner, calls } = door(undefined, FRESH_STAYS);
    const opened = runner.send({ kind: 'push', by: 'ana' });
    calls.length = 0;

    expect(runner.send({ kind: 'push', by: 'ben' })).toBe(opened);
    expect(runner.snapshot()).toBe(opened);
    expect(calls).toEqual([]);
  });

  test('a subscriber that unsubscribes hears nothing more', () => {
    const { runner } = door();
    const late = vi.fn();
    const unsubscribe = runner.subscribe(late);
    unsubscribe();

    runner.send({ kind: 'push', by: 'ana' });
    expect(late).not.toHaveBeenCalled();
  });
});
