import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { MACHINE_NAME_SCAN_ROOT } from './machine-convention.reads';
import { COMMENTS_MACHINE_NAMES } from './transition-telemetry';

type Exports = Readonly<Record<string, unknown>>;
type Table = Readonly<Record<string, Readonly<Record<string, unknown>>>>;
type Step = (state: unknown, event: unknown) => { readonly step: unknown; readonly next: unknown };

interface SteppedMachine {
  readonly file: string;
  readonly table: Table;
  readonly step: Step;
}

interface Samples {
  readonly states: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, unknown>>;
  readonly exits: readonly unknown[];
  readonly landedKind: (next: unknown) => unknown;
}

const TABLE_EXPORT = /^[A-Z][A-Z0-9_]*_TRANSITIONS$/;
const STEP_EXPORT = /^step[A-Z]\w*$/;
const STEPPED_FILE = /-machine\.ts$/;
const STEP_KINDS: readonly unknown[] = ['move', 'stay', 'refuse'];

const MACHINE_MODULES = import.meta.glob<Exports>(
  ['./*.ts', '!./*.test.ts', '!./*.test-helper.ts', '!./*.reads.ts'],
  { eager: true },
);
const SAMPLE_MODULES = import.meta.glob<Exports>('./*-machine.test-helper.ts', { eager: true });

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pascal(constant: string): string {
  return constant
    .toLowerCase()
    .replace(/(?:^|_)([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function findSteppedMachines(modules: Readonly<Record<string, Exports>>): {
  readonly machines: readonly SteppedMachine[];
  readonly problems: readonly string[];
} {
  const machines: SteppedMachine[] = [];
  const problems: string[] = [];
  for (const [file, exports] of Object.entries(modules)) {
    const names = Object.keys(exports);
    const tables = names.filter((name) => TABLE_EXPORT.test(name));
    const steps = names.filter(
      (name) => STEP_EXPORT.test(name) && typeof exports[name] === 'function',
    );
    if (tables.length === 0 && steps.length === 0) {
      if (STEPPED_FILE.test(file))
        problems.push(`${file} is named as a stepped machine but exports no table or step`);
      continue;
    }
    if (!STEPPED_FILE.test(file))
      problems.push(`${file} exports a transition table or step but is not named *-machine.ts`);
    const [table] = tables;
    const [step] = steps;
    if (tables.length !== 1 || steps.length !== 1 || table === undefined || step === undefined) {
      problems.push(
        `${file} exports ${tables.length} tables and ${steps.length} steps, not one each`,
      );
      continue;
    }
    const paired = `step${pascal(table.slice(0, -'_TRANSITIONS'.length))}`;
    if (step !== paired) {
      problems.push(`${file} pairs ${table} with ${step}, not ${paired}`);
      continue;
    }
    machines.push({ file, table: exports[table] as Table, step: exports[step] as Step });
  }
  return { machines, problems };
}

function tableShape(table: Table): { readonly events: string[]; readonly states: string[] } {
  const events = Object.keys(table);
  const [first] = events;
  return { events, states: first === undefined ? [] : Object.keys(table[first] ?? {}) };
}

function tableProblems({ file, table }: SteppedMachine, exits: readonly unknown[]): string[] {
  const { events, states } = tableShape(table);
  if (states.length === 0) return [`${file} has an empty transition table`];
  const targets: readonly unknown[] = [...states, ...exits];
  const problems: string[] = [];
  for (const event of events) {
    const row = table[event] ?? {};
    const covered = Object.keys(row);
    if (covered.length !== states.length || !states.every((state) => covered.includes(state)))
      problems.push(`${file} ${event} covers ${covered.join(', ')}, not ${states.join(', ')}`);
    for (const [state, cell] of Object.entries(row)) {
      const where = `${file} ${event} in ${state}`;
      const kind = field(cell, 'kind');
      if (!STEP_KINDS.includes(kind)) problems.push(`${where} is not a move, stay or refuse step`);
      if (kind === 'move' && !targets.includes(field(cell, 'to')))
        problems.push(`${where} moves to ${String(field(cell, 'to'))}, which is not a state`);
      if (kind === 'refuse' && typeof field(cell, 'refusal') !== 'string')
        problems.push(`${where} refuses without naming why`);
    }
  }
  return problems;
}

function samplesFor(file: string, helpers: Readonly<Record<string, Exports>>): Samples | string {
  const helper = file.replace(/\.ts$/, '.test-helper.ts');
  const exports = helpers[helper];
  if (exports === undefined) return `${file} has no samples in ${helper}`;
  const { STATES, EVENTS, EXITS, landedKind } = exports;
  if (!isRecord(STATES) || !isRecord(EVENTS))
    return `${helper} exports no STATES and EVENTS sample records`;
  return {
    states: STATES,
    events: EVENTS,
    exits: Array.isArray(EXITS) ? EXITS : [],
    landedKind:
      typeof landedKind === 'function' ? (next) => landedKind(next) : (next) => field(next, 'kind'),
  };
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key) => right.includes(key));
}

function cellProblems(machine: SteppedMachine, samples: Samples): string[] {
  const { file, table, step } = machine;
  const { events, states } = tableShape(table);
  const problems: string[] = [];
  if (!sameKeys(Object.keys(samples.states), states))
    problems.push(`${file} samples states ${Object.keys(samples.states).join(', ')}`);
  if (!sameKeys(Object.keys(samples.events), events))
    problems.push(`${file} samples events ${Object.keys(samples.events).join(', ')}`);
  for (const [kind, sample] of Object.entries(samples.states)) {
    const landed = samples.landedKind(sample);
    if (landed !== kind) problems.push(`${file} sample state ${kind} is in ${String(landed)}`);
  }
  for (const event of events) {
    for (const state of states) {
      const where = `${file} ${event} in ${state}`;
      const before = samples.states[state];
      const happened = samples.events[event];
      const cell = table[event]?.[state];
      if (before === undefined || happened === undefined) continue;
      let result: ReturnType<Step>;
      try {
        result = step(before, happened);
      } catch (error) {
        problems.push(`${where} throws ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (result.step !== cell) {
        problems.push(`${where} steps to ${JSON.stringify(result.step)}, not its table cell`);
        continue;
      }
      if (field(cell, 'kind') === 'move') {
        const landed = samples.landedKind(result.next);
        if (landed !== field(cell, 'to'))
          problems.push(`${where} lands in ${String(landed)}, not ${String(field(cell, 'to'))}`);
      } else if (result.next !== before) {
        problems.push(`${where} is a ${String(field(cell, 'kind'))} step but changes the state`);
      }
    }
  }
  return problems;
}

function conventionProblems(machine: SteppedMachine, samples: Samples | string): string[] {
  if (typeof samples === 'string') return [samples];
  return [...tableProblems(machine, samples.exits), ...cellProblems(machine, samples)];
}

const CALLEE = /\b(?:trackCommentsTransitions|recordCommentsTransition)\b/g;

function skipSpace(source: string, at: number): number {
  let index = at;
  while (index < source.length && /\s/.test(source.charAt(index))) index += 1;
  return index;
}

function afterTypeArguments(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source.charAt(index);
    if (char === '<') depth += 1;
    if (char === '>' && source.charAt(index - 1) !== '=') depth -= 1;
    if (depth === 0) return index + 1;
  }
  return source.length;
}

function reportedMachineNames(source: string): {
  readonly names: readonly string[];
  readonly unread: number;
} {
  const names: string[] = [];
  let unread = 0;
  for (const match of source.matchAll(CALLEE)) {
    let at = skipSpace(source, match.index + match[0].length);
    const opener = source.charAt(at);
    if (opener !== '<' && opener !== '(') continue;
    if (opener === '<') at = skipSpace(source, afterTypeArguments(source, at));
    if (source.charAt(at) !== '(') {
      unread += 1;
      continue;
    }
    const literal = /^(['"`])([a-z_]+)\1/.exec(source.slice(skipSpace(source, at + 1)));
    if (literal?.[2] === undefined) unread += 1;
    else names.push(literal[2]);
  }
  return { names, unread };
}

const APP_SRC = join(import.meta.dirname, '..', '..', '..', '..', '..', MACHINE_NAME_SCAN_ROOT);
const HELPER_FILE = join(import.meta.dirname, 'transition-telemetry.ts');
const SCANNED_FILE = /\.(?:ts|tsx|mts|cts)$/;
const TEST_FILE = /\.(?:test|test-helper)\.(?:ts|tsx|mts|cts)$/;

function scanAppSource(): {
  readonly files: number;
  readonly names: ReadonlySet<string>;
  readonly unread: readonly string[];
} {
  const names = new Set<string>();
  const unread: string[] = [];
  let files = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!SCANNED_FILE.test(entry.name) || TEST_FILE.test(entry.name) || full === HELPER_FILE)
        continue;
      files += 1;
      const reported = reportedMachineNames(readFileSync(full, 'utf8'));
      for (const name of reported.names) names.add(name);
      if (reported.unread > 0) unread.push(relative(APP_SRC, full));
    }
  };
  walk(APP_SRC);
  return { files, names, unread };
}

type Door = { readonly kind: 'open' } | { readonly kind: 'shut' };
type DoorEvent = { readonly kind: 'push' } | { readonly kind: 'pull' };

const DOOR_TRANSITIONS: Table = {
  push: { open: { kind: 'stay' }, shut: { kind: 'move', to: 'open' } },
  pull: { open: { kind: 'move', to: 'shut' }, shut: { kind: 'refuse', refusal: 'already-shut' } },
};

const OPEN: Door = { kind: 'open' };
const SHUT: Door = { kind: 'shut' };

const DOOR_SAMPLES: Samples = {
  states: { open: OPEN, shut: SHUT },
  events: { push: { kind: 'push' }, pull: { kind: 'pull' } },
  exits: [],
  landedKind: (next) => field(next, 'kind'),
};

function doorMachine(table: Table, next: (state: Door, step: unknown) => Door): SteppedMachine {
  return {
    file: './door-machine.ts',
    table,
    step: (state, event) => {
      const step = table[(event as DoorEvent).kind]?.[(state as Door).kind];
      return { step, next: next(state as Door, step) };
    },
  };
}

const enterTarget = (state: Door, step: unknown): Door =>
  field(step, 'kind') === 'move' ? { kind: field(step, 'to') as Door['kind'] } : state;

describe('the comments machine convention checker', () => {
  test('finds a stepped machine by its table and step pair and names every misfit', () => {
    const step = () => ({ step: null, next: null });
    const { machines, problems } = findSteppedMachines({
      './door-machine.ts': { DOOR_TRANSITIONS, stepDoor: step },
      './door-readiness.ts': { deriveDoorReadiness: () => 'open' },
      './hinge.ts': { HINGE_TRANSITIONS: {}, stepHinge: step },
      './latch-machine.ts': { deriveLatch: () => 'open' },
      './bolt-machine.ts': { BOLT_TRANSITIONS: {}, stepLatch: step },
    });
    expect(machines.map((machine) => machine.file)).toEqual(['./door-machine.ts', './hinge.ts']);
    expect(problems).toEqual([
      './hinge.ts exports a transition table or step but is not named *-machine.ts',
      './latch-machine.ts is named as a stepped machine but exports no table or step',
      './bolt-machine.ts pairs BOLT_TRANSITIONS with stepLatch, not stepBolt',
    ]);
  });

  const door = doorMachine(DOOR_TRANSITIONS, enterTarget);

  test('passes a machine whose step function is its table', () => {
    expect(conventionProblems(door, DOOR_SAMPLES)).toEqual([]);
  });

  test.each([
    {
      broken: 'a step that answers one cell itself',
      machine: {
        ...door,
        step: (state: unknown, event: unknown) =>
          field(state, 'kind') === 'shut' && field(event, 'kind') === 'pull'
            ? { step: { kind: 'stay' }, next: state }
            : door.step(state, event),
      },
      expected: ['./door-machine.ts pull in shut steps to {"kind":"stay"}, not its table cell'],
    },
    {
      broken: 'a move to a state the table does not have',
      machine: doorMachine(
        {
          ...DOOR_TRANSITIONS,
          push: { open: { kind: 'stay' }, shut: { kind: 'move', to: 'ajar' } },
        },
        enterTarget,
      ),
      expected: ['./door-machine.ts push in shut moves to ajar, which is not a state'],
    },
    {
      broken: 'a row that leaves a state out',
      machine: doorMachine(
        { ...DOOR_TRANSITIONS, pull: { open: { kind: 'move', to: 'shut' } } },
        enterTarget,
      ),
      expected: ['./door-machine.ts pull covers open, not open, shut'],
    },
    {
      broken: 'a stay or refusal that changes the state',
      machine: doorMachine(DOOR_TRANSITIONS, (state, step) =>
        field(step, 'kind') === 'move' ? enterTarget(state, step) : { ...state },
      ),
      expected: [
        './door-machine.ts push in open is a stay step but changes the state',
        './door-machine.ts pull in shut is a refuse step but changes the state',
      ],
    },
    {
      broken: 'a move that lands somewhere else',
      machine: doorMachine(DOOR_TRANSITIONS, () => OPEN),
      expected: [
        './door-machine.ts pull in open lands in open, not shut',
        './door-machine.ts pull in shut is a refuse step but changes the state',
      ],
    },
    {
      broken: 'a refusal that names no reason',
      machine: doorMachine(
        {
          ...DOOR_TRANSITIONS,
          pull: { open: { kind: 'move', to: 'shut' }, shut: { kind: 'refuse' } },
        },
        enterTarget,
      ),
      expected: ['./door-machine.ts pull in shut refuses without naming why'],
    },
    {
      broken: 'a cell that is not a move, stay or refuse step',
      machine: doorMachine(
        {
          ...DOOR_TRANSITIONS,
          pull: { open: { kind: 'move', to: 'shut' }, shut: { kind: 'skip' } },
        },
        enterTarget,
      ),
      expected: ['./door-machine.ts pull in shut is not a move, stay or refuse step'],
    },
  ])('fails $broken', ({ machine, expected }) => {
    expect(conventionProblems(machine, DOOR_SAMPLES)).toEqual(expected);
  });

  test.each([
    {
      missing: 'a state',
      samples: { ...DOOR_SAMPLES, states: { open: OPEN } },
      expected: ['./door-machine.ts samples states open'],
    },
    {
      missing: 'an event',
      samples: { ...DOOR_SAMPLES, events: { push: { kind: 'push' } } },
      expected: ['./door-machine.ts samples events push'],
    },
  ])('fails samples that leave out $missing', ({ samples, expected }) => {
    expect(conventionProblems(door, samples)).toEqual(expected);
  });

  test('asks a machine without samples for them, and refuses a mislabelled sample', () => {
    expect(conventionProblems(door, samplesFor(door.file, {}))).toEqual([
      './door-machine.ts has no samples in ./door-machine.test-helper.ts',
    ]);
    expect(
      conventionProblems(door, { ...DOOR_SAMPLES, states: { open: SHUT, shut: SHUT } }),
    ).toEqual([
      './door-machine.ts sample state open is in shut',
      './door-machine.ts push in open steps to {"kind":"move","to":"open"}, not its table cell',
      './door-machine.ts pull in open steps to {"kind":"refuse","refusal":"already-shut"}, not its table cell',
    ]);
  });

  test('reads the machine name at every helper call, and counts a call it cannot read', () => {
    const source = [
      "import { trackCommentsTransitions } from './machines/transition-telemetry';",
      'type Tracker = ReturnType<typeof trackCommentsTransitions>;',
      'const a = trackCommentsTransitions<',
      '  Map<string, number>,',
      '  Trigger',
      ">(\n  'outbox_scheduler',\n);",
      "const b = trackCommentsTransitions('principal');",
      "recordCommentsTransition<Label, Event>('card_action', transition);",
      'const c = trackCommentsTransitions<Label, Event>(machineName);',
      "const d = recordCommentsTransitions('not_the_helper');",
    ].join('\n');
    expect(reportedMachineNames(source)).toEqual({
      names: ['outbox_scheduler', 'principal', 'card_action'],
      unread: 1,
    });
  });
});

describe('the comments machines in this folder', () => {
  const { machines, problems } = findSteppedMachines(MACHINE_MODULES);

  test('are each a stepped machine named <name>-machine.ts or a derived machine', () => {
    expect(problems).toEqual([]);
    expect(machines.map((machine) => machine.file).sort()).toEqual(
      Object.keys(MACHINE_MODULES)
        .filter((file) => STEPPED_FILE.test(file))
        .sort(),
    );
    expect(machines.length).toBeGreaterThan(0);
  });

  for (const machine of machines) {
    test(`${machine.file} steps every event in every state to its table cell`, () => {
      expect(conventionProblems(machine, samplesFor(machine.file, SAMPLE_MODULES))).toEqual([]);
    });
  }
});

describe('the comments machine names', () => {
  test('are each given to the transition telemetry helper, and only they are', () => {
    const scanned = scanAppSource();
    expect(scanned.files).toBeGreaterThan(0);
    expect(scanned.unread).toEqual([]);
    expect([...scanned.names].sort()).toEqual([...COMMENTS_MACHINE_NAMES].sort());
    expect(new Set(COMMENTS_MACHINE_NAMES).size).toBe(COMMENTS_MACHINE_NAMES.length);
  });
});
