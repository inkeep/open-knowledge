import { describe, expect, test } from 'vitest';
import { readConvergedExpectedDifferences } from '../stress/_helpers/converged-expected-differences.ts';

const PORT_TASK = /^T\d+ \(PRD-\d+\)$/;

function owedEntries(): { entry: string; owed: string }[] {
  const { capabilities, surfaces, behaviors } = readConvergedExpectedDifferences();
  return [
    ...capabilities.map((entry) => ({ entry: `capability ${entry.id}`, owed: entry.owed })),
    ...surfaces.map((entry) => ({ entry: `${entry.kind} ${entry.name}`, owed: entry.owed })),
    ...behaviors.map((entry) => ({ entry: `behavior ${entry.id}`, owed: entry.owed })),
  ].flatMap(({ entry, owed }) => (owed === undefined ? [] : [{ entry, owed }]));
}

describe("the converged host's expected-difference list", () => {
  test('names the port task that owes each owed entry', () => {
    expect(owedEntries().filter(({ owed }) => !PORT_TASK.test(owed))).toEqual([]);
  });

  test('keeps no owed entry once local brains boot only the store-backed host', () => {
    expect(
      owedEntries(),
      'T16 raised the locator version ceiling to 3 outside a test sandbox, so local projects now boot only the store-backed host. Each owed entry is a difference a port task still owes, so it must leave the list before the flip.',
    ).toEqual([]);
  });
});
