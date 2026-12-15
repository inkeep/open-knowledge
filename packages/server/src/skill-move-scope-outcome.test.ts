import { afterEach, expect, test, vi } from 'vitest';

const added = vi.hoisted(() => [] as unknown[]);
const logged = vi.hoisted(() => [] as unknown[]);

vi.mock('./telemetry.ts', () => ({
  getMeter: () => ({
    createCounter: () => ({ add: (_value: number, attributes: unknown) => added.push(attributes) }),
  }),
}));

vi.mock('./logger.ts', () => ({
  getLogger: () => ({
    warn: (fields: unknown) => logged.push(fields),
    error: (fields: unknown) => logged.push(fields),
    debug: (fields: unknown) => logged.push(fields),
  }),
}));

const { createSkillMoveScopeOutcomeRecorder } = await import('./skill-move-scope-outcome.ts');

afterEach(() => {
  added.length = 0;
  logged.length = 0;
});

test('move outcome metrics and logs keep the hyphenated state names existing queries filter on', () => {
  const record = createSkillMoveScopeOutcomeRecorder();

  record('nothing_written', undefined, 'occupant_unverifiable', { status: 409 });
  record('destination_retained_blocking', 'intact', undefined, { status: 409 });
  record('success', undefined, undefined, { logLevel: 'debug' });

  expect(added).toEqual([
    {
      move_state: 'nothing-written',
      source_state: 'none',
      retention_ledger: 'occupant-unverifiable',
    },
    {
      move_state: 'destination-retained-blocking',
      source_state: 'intact',
      retention_ledger: 'none',
    },
    { move_state: 'success', source_state: 'none', retention_ledger: 'none' },
  ]);
  expect(logged).toMatchObject([
    { moveState: 'nothing-written', retentionLedger: 'occupant-unverifiable' },
    { moveState: 'destination-retained-blocking', sourceState: 'intact', retentionLedger: null },
    { moveState: 'success', retentionLedger: null },
  ]);
});
