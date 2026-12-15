import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  durationCosts,
  partitionByDuration,
  readTestDurations,
  UNIT_TEST_DURATIONS_SCHEMA,
} from './unit-test-durations.mjs';

const dirs = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

function packageDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-unit-test-durations-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  return dir;
}

const record = (files) => ({ schema: UNIT_TEST_DURATIONS_SCHEMA, runs: [1], files });

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function suite(seed, count) {
  const random = seededRandom(seed);
  const paths = Array.from(
    { length: count },
    (_, index) => `src/case-${String(index).padStart(3, '0')}.test.ts`,
  );
  const seconds = new Map();
  for (const path of paths) {
    const roll = random();
    if (roll < 0.15) continue;
    seconds.set(path, Math.round((roll < 0.25 ? 120 + random() * 200 : random() * 25) * 10) / 10);
  }
  seconds.set('src/deleted-since.test.ts', 40);
  return { paths, seconds };
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

describe('partitionByDuration places every file in exactly one cell', () => {
  test.each([1, 2, 3, 6, 8])(
    'over %i cell(s), with recorded, unrecorded and stale entries',
    (cells) => {
      const { paths, seconds } = suite(cells, 120);
      const { costOf } = durationCosts(seconds);
      const split = partitionByDuration(paths, costOf, cells);
      expect(split.cells).toHaveLength(cells);
      expect(split.cells.flat().toSorted()).toEqual(paths.toSorted());
      expect(new Set(split.cells.flat()).size).toBe(paths.length);
    },
  );

  test('a file listed twice still lands in one cell', () => {
    const { costOf } = durationCosts(new Map([['src/a.test.ts', 5]]));
    const split = partitionByDuration(
      ['src/a.test.ts', 'src/b.test.ts', 'src/a.test.ts'],
      costOf,
      2,
    );
    expect(split.cells.flat().toSorted()).toEqual(['src/a.test.ts', 'src/b.test.ts']);
  });

  test('a file with no recorded time is placed, costed at the median of the recorded files', () => {
    const seconds = new Map([
      ['src/fast.test.ts', 1],
      ['src/middle.test.ts', 4],
      ['src/slow.test.ts', 30],
    ]);
    const { costOf, fallback } = durationCosts(seconds);
    expect(fallback).toBe(40);
    expect(costOf('src/new.test.ts')).toBe(40);
    const split = partitionByDuration(
      ['src/fast.test.ts', 'src/middle.test.ts', 'src/slow.test.ts', 'src/new.test.ts'],
      costOf,
      2,
    );
    expect(split.cells.flat()).toContain('src/new.test.ts');
    expect(split.cells.map((cell) => cell.toSorted())).toEqual([
      ['src/slow.test.ts'],
      ['src/fast.test.ts', 'src/middle.test.ts', 'src/new.test.ts'],
    ]);
  });

  test('with no record at all, files spread by count', () => {
    const { costOf } = durationCosts(new Map());
    const paths = Array.from({ length: 13 }, (_, index) => `src/f${index}.test.ts`);
    const split = partitionByDuration(paths, costOf, 4);
    expect(split.cells.map((cell) => cell.length).toSorted()).toEqual([3, 3, 3, 4]);
  });
});

describe('partitionByDuration balances cells by recorded time', () => {
  test.each([1, 7, 19, 42])(
    'no single file can move from the heaviest cell to the lightest and lower it (seed %i)',
    (seed) => {
      const { paths, seconds } = suite(seed, 257);
      const { costOf } = durationCosts(seconds);
      const split = partitionByDuration(paths, costOf, 6);
      const loads = split.cells.map((cell) => sum(cell.map(costOf)));
      expect(split.loads).toEqual(loads);
      const heaviest = loads.indexOf(Math.max(...loads));
      const lightest = loads.indexOf(Math.min(...loads));
      for (const path of split.cells[heaviest])
        expect(loads[lightest] + costOf(path), path).toBeGreaterThanOrEqual(loads[heaviest]);
    },
  );

  test('files that record no measurable time spread across the cells by count', () => {
    const seconds = new Map([
      ['src/heavy-a.test.ts', 0.3],
      ['src/heavy-b.test.ts', 0.3],
      ['src/heavy-c.test.ts', 0.2],
      ...Array.from({ length: 12 }, (_, index) => [
        `src/instant-${String(index).padStart(2, '0')}.test.ts`,
        0,
      ]),
    ]);
    const { costOf } = durationCosts(seconds);
    const split = partitionByDuration([...seconds.keys()], costOf, 3);
    expect(split.cells.map((cell) => cell.length)).toEqual([5, 5, 5]);
  });

  test('a file costlier than all the rest together gets a cell of its own', () => {
    const seconds = new Map([
      ['src/huge.test.ts', 300],
      ...Array.from({ length: 10 }, (_, index) => [`src/s${index}.test.ts`, 5]),
    ]);
    const { costOf } = durationCosts(seconds);
    const split = partitionByDuration([...seconds.keys()], costOf, 2);
    expect(split.cells.find((cell) => cell.includes('src/huge.test.ts'))).toEqual([
      'src/huge.test.ts',
    ]);
  });
});

describe('partitionByDuration is the same in every process', () => {
  test('the order the files arrive in does not change the partition', () => {
    const { paths, seconds } = suite(5, 90);
    const { costOf } = durationCosts(seconds);
    const forward = partitionByDuration(paths, costOf, 6);
    const reversed = partitionByDuration(paths.toReversed(), costOf, 6);
    const shuffled = partitionByDuration(
      paths.toSorted((a, b) => (a.slice(-9) < b.slice(-9) ? -1 : 1)),
      costOf,
      6,
    );
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
  });

  test('each time costs its nearest whole tenth of a second, so every process adds the same numbers', () => {
    const { costOf } = durationCosts(
      new Map([
        ['src/a.test.ts', 0.24],
        ['src/b.test.ts', 0.37],
        ['src/c.test.ts', 0.58],
      ]),
    );
    const split = partitionByDuration(
      ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/unrecorded.test.ts'],
      costOf,
      1,
    );
    expect(split.loads).toEqual([16]);
  });
});

describe('readTestDurations reads every duration record beside a package config', () => {
  test('it merges the record and its sibling records', () => {
    const dir = packageDir({
      'test-durations.json': record({ 'src/a.test.ts': 1.5 }),
      'test-durations.extra.json': record({ 'src/b.test.ts': 2 }),
      'package.json': '{}',
      'durations.json': record({ 'src/ignored.test.ts': 9 }),
    });
    const read = readTestDurations(dir);
    expect(read.records).toEqual(['test-durations.extra.json', 'test-durations.json']);
    expect([...read.seconds]).toEqual([
      ['src/b.test.ts', 2],
      ['src/a.test.ts', 1.5],
    ]);
  });

  test('a package with no record reads as empty', () => {
    expect(readTestDurations(packageDir({ 'package.json': '{}' }))).toEqual({
      records: [],
      seconds: new Map(),
    });
  });

  test.each([
    ['text that is not JSON', '<<<<<<< HEAD\n{}', 'is not JSON'],
    [
      'another schema',
      { schema: 'ok-test-durations/1', files: {} },
      `is not ${UNIT_TEST_DURATIONS_SCHEMA}`,
    ],
    ['no files table', { schema: UNIT_TEST_DURATIONS_SCHEMA, files: [] }, 'names no files table'],
    ['a negative time', record({ 'src/a.test.ts': -1 }), 'src/a.test.ts'],
    ['a time that is not a number', record({ 'src/a.test.ts': '3' }), 'src/a.test.ts'],
  ])('a record holding %s is refused with its path', (_, body, message) => {
    const dir = packageDir({ 'test-durations.json': body });
    expect(() => readTestDurations(dir)).toThrow(join(dir, 'test-durations.json'));
    expect(() => readTestDurations(dir)).toThrow(message);
  });
});
