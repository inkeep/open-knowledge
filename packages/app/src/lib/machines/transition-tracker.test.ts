import { describe, expect, test } from 'vitest';
import {
  type Transition,
  type TransitionRefusal,
  type TransitionSink,
  trackTransitions,
} from './transition-tracker';

type Label = 'closed' | 'open' | 'locked';
type Trigger = 'opened' | 'closed' | 'locked';

function recorder() {
  const transitions: Transition<Label, Trigger>[] = [];
  const refusals: TransitionRefusal<Label, Trigger, 'jammed'>[] = [];
  const sink: TransitionSink<Label, Trigger, 'jammed'> = {
    transition: (transition) => transitions.push(transition),
    refusal: (refusal) => refusals.push(refusal),
  };
  let now = 1_000;
  return {
    sink,
    transitions,
    refusals,
    now: () => now,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe('transition tracker', () => {
  test('reports each change of label with how long the last one lasted, from the initial label', () => {
    const record = recorder();
    const tracker = trackTransitions(record.sink, 'closed', record.now);

    record.tick(40.4);
    tracker.enter('open', 'opened');
    record.tick(250);
    tracker.enter('closed', 'closed');

    expect(record.transitions).toEqual([
      { trigger: 'opened', from: 'closed', to: 'open', durationMs: 40 },
      { trigger: 'closed', from: 'open', to: 'closed', durationMs: 250 },
    ]);
  });

  test('a step that keeps the label reports nothing and keeps counting from the last change', () => {
    const record = recorder();
    const tracker = trackTransitions(record.sink, 'closed', record.now);

    record.tick(100);
    tracker.enter('closed', 'closed');
    record.tick(100);
    tracker.enter('locked', 'locked');

    expect(record.transitions).toEqual([
      { trigger: 'locked', from: 'closed', to: 'locked', durationMs: 200 },
    ]);
  });

  test('a refusal is reported against the label the machine is in, without moving it', () => {
    const record = recorder();
    const tracker = trackTransitions(record.sink, 'closed', record.now);
    tracker.enter('locked', 'locked');

    tracker.refused('opened', 'jammed');
    record.tick(10);
    tracker.enter('closed', 'closed');

    expect(record.refusals).toEqual([{ trigger: 'opened', state: 'locked', refusal: 'jammed' }]);
    expect(record.transitions.at(-1)).toEqual({
      trigger: 'closed',
      from: 'locked',
      to: 'closed',
      durationMs: 10,
    });
  });
});
