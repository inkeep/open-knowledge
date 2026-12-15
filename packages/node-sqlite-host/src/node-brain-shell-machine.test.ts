import { describe, expect, test } from 'vitest';
import {
  NODE_BRAIN_SHELL_BOOTING,
  NODE_BRAIN_SHELL_TRANSITIONS,
  type NodeBrainShellEvent,
  type NodeBrainShellEventKind,
  type NodeBrainShellRefusal,
  type NodeBrainShellState,
  stepNodeBrainShell,
} from './node-brain-shell-machine.ts';

const STATES = {
  booting: NODE_BRAIN_SHELL_BOOTING,
  serving: { kind: 'serving' },
  'importing-again': { kind: 'importing-again' },
  'closing-before-boot': { kind: 'closing', booted: false },
  'closing-after-boot': { kind: 'closing', booted: true },
} as const satisfies Record<string, NodeBrainShellState>;

type Variant = keyof typeof STATES;

const EVENTS: Record<NodeBrainShellEventKind, NodeBrainShellEvent> = {
  listening: { kind: 'listening' },
  'import-again-requested': { kind: 'import-again-requested' },
  'import-again-finished': { kind: 'import-again-finished' },
  'import-again-failed': { kind: 'import-again-failed' },
  'close-requested': { kind: 'close-requested' },
};

type Expected = NodeBrainShellState | 'stay' | NodeBrainShellRefusal;

const closingAfterBoot: Expected = { kind: 'closing', booted: true };

const EXPECTED: Record<NodeBrainShellEventKind, Record<Variant, Expected>> = {
  listening: {
    booting: { kind: 'serving' },
    serving: 'not-booting',
    'importing-again': 'not-booting',
    'closing-before-boot': 'not-booting',
    'closing-after-boot': 'not-booting',
  },
  'import-again-requested': {
    booting: 'not-serving',
    serving: { kind: 'importing-again' },
    'importing-again': 'stay',
    'closing-before-boot': 'stay',
    'closing-after-boot': 'stay',
  },
  'import-again-finished': {
    booting: 'not-importing',
    serving: 'not-importing',
    'importing-again': { kind: 'serving' },
    'closing-before-boot': 'stay',
    'closing-after-boot': 'stay',
  },
  'import-again-failed': {
    booting: 'not-importing',
    serving: 'not-importing',
    'importing-again': closingAfterBoot,
    'closing-before-boot': 'stay',
    'closing-after-boot': 'stay',
  },
  'close-requested': {
    booting: { kind: 'closing', booted: false },
    serving: closingAfterBoot,
    'importing-again': closingAfterBoot,
    'closing-before-boot': 'stay',
    'closing-after-boot': 'stay',
  },
};

describe('the node brain shell transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([variant, expected]) =>
        [event as NodeBrainShellEventKind, variant as Variant, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    const tableKinds = new Set(
      Object.values(NODE_BRAIN_SHELL_TRANSITIONS).flatMap((row) => Object.keys(row)),
    );
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(tableKinds);
    expect(cells).toHaveLength(
      Object.keys(NODE_BRAIN_SHELL_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, variant, expected) => {
    const state = STATES[variant];
    const { step, next } = stepNodeBrainShell(state, EVENTS[event]);
    expect(step).toBe(NODE_BRAIN_SHELL_TRANSITIONS[event][state.kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});
