import { expect, test } from 'vitest';
import { createMachineTransitionLog } from './machine-transition-log.ts';

type ExampleStep =
  | { readonly kind: 'move'; readonly to: 'idle' | 'busy' }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: 'not-busy' };

const EXAMPLE_TRANSITIONS: Readonly<
  Record<'start' | 'finish', Readonly<Record<'idle' | 'busy', ExampleStep>>>
> = {
  start: { idle: { kind: 'move', to: 'busy' }, busy: { kind: 'stay' } },
  finish: { idle: { kind: 'refuse', refusal: 'not-busy' }, busy: { kind: 'move', to: 'idle' } },
};

function recorded() {
  const lines: { level: 'info' | 'warn'; fields: object }[] = [];
  const clock = { ms: 1_000 };
  const log = createMachineTransitionLog({
    machine: 'example',
    transitions: EXAMPLE_TRANSITIONS,
    logger: {
      info: (fields) => lines.push({ level: 'info', fields }),
      warn: (fields) => lines.push({ level: 'warn', fields }),
    },
    now: () => clock.ms,
  });
  return { lines, clock, log };
}

test('a change of state is logged at info with how long the machine spent in the state it left', () => {
  const { lines, clock, log } = recorded();
  clock.ms = 1_250;
  log.moved('start', 'idle', 'busy');
  clock.ms = 1_900;
  log.moved('finish', 'busy', 'idle');

  expect(lines).toEqual([
    {
      level: 'info',
      fields: {
        event: 'example.transition',
        trigger: 'start',
        from: 'idle',
        to: 'busy',
        durationMs: 250,
      },
    },
    {
      level: 'info',
      fields: {
        event: 'example.transition',
        trigger: 'finish',
        from: 'busy',
        to: 'idle',
        durationMs: 650,
      },
    },
  ]);
});

test('a move that keeps the kind is not a transition and does not restart the time in that state', () => {
  const { lines, clock, log } = recorded();
  clock.ms = 1_100;
  log.moved('start', 'idle', 'idle');
  clock.ms = 1_400;
  log.moved('start', 'idle', 'busy');

  expect(lines).toEqual([
    {
      level: 'info',
      fields: expect.objectContaining({ from: 'idle', to: 'busy', durationMs: 400 }),
    },
  ]);
});

test('a refusal is logged at warn with the event, the state and why', () => {
  const { lines, log } = recorded();
  log.refused('finish', 'idle', 'not-busy');

  expect(lines).toEqual([
    {
      level: 'warn',
      fields: { event: 'example.refused', trigger: 'finish', state: 'idle', refusal: 'not-busy' },
    },
  ]);
});
