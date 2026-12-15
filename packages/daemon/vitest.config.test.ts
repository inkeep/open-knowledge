import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  type PackageSlice,
  packageShards,
  packageSlice,
} from '../../test-support/package-slices.test-helper';
import { durationCosts, readTestDurations } from '../../test-support/unit-test-durations.mjs';

const PACKAGE = new URL('./', import.meta.url);
const UNRECORDED = 'src/added-after-the-record.test.ts';
const recorded = readTestDurations(fileURLToPath(PACKAGE)).seconds;
const shards = packageShards(PACKAGE);

describe("the daemon's --shard slices, as its package scripts run them", () => {
  const slices: PackageSlice[] = [];

  beforeAll(async () => {
    expect(shards.length).toBeGreaterThan(1);
    for (const shard of shards) slices.push(await packageSlice(PACKAGE, shard, [UNRECORDED]));
  }, 120_000);

  test('every daemon test file runs in exactly one slice, a file the record does not hold included', () => {
    expect(recorded.has(UNRECORDED)).toBe(false);
    const { listed } = slices[0];
    expect(listed).toContain(UNRECORDED);
    expect(listed.length).toBeGreaterThan(shards.length);
    for (const slice of slices) expect(slice.listed).toEqual(listed);
    const ran = slices.flatMap((slice) => slice.ran);
    expect(ran.toSorted()).toEqual(listed);
    expect(new Set(ran).size).toBe(ran.length);
  });

  test('no single file can move from the slice with the most recorded time to the one with the least and lower it', () => {
    const { costOf } = durationCosts(recorded);
    const loads = slices.map(({ ran }) => ran.reduce((sum, path) => sum + costOf(path), 0));
    const heaviest = loads.indexOf(Math.max(...loads));
    const lightest = loads.indexOf(Math.min(...loads));
    for (const path of slices[heaviest].ran)
      expect(loads[lightest] + costOf(path), path).toBeGreaterThanOrEqual(loads[heaviest]);
  });
});
