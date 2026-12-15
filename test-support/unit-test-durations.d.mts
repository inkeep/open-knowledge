export const UNIT_TEST_DURATIONS_SCHEMA: 'ok-unit-test-durations/1';

export function readTestDurations(packageDir: string): {
  records: string[];
  seconds: Map<string, number>;
};

export function tenthsAsSeconds(tenths: number): string;

export function durationCosts(seconds: ReadonlyMap<string, number>): {
  fallback: number;
  costOf: (path: string) => number;
};

export function partitionByDuration(
  paths: readonly string[],
  costOf: (path: string) => number,
  cells: number,
  firstCellOverhead?: number,
): { cells: string[][]; loads: number[] };
