import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const UNIT_TEST_DURATIONS_SCHEMA = 'ok-unit-test-durations/1';
const RECORD = /^test-durations(?:\.[a-z]+)?\.json$/;

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function recordProblem(record) {
  if (record?.schema !== UNIT_TEST_DURATIONS_SCHEMA)
    return `is not ${UNIT_TEST_DURATIONS_SCHEMA} (its schema is '${record?.schema ?? ''}')`;
  const files = record.files;
  if (files === null || typeof files !== 'object' || Array.isArray(files))
    return 'names no files table';
  for (const [file, seconds] of Object.entries(files))
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      return `gives ${file} no usable time`;
  return null;
}

export function readTestDurations(packageDir) {
  const records = readdirSync(packageDir)
    .filter((name) => RECORD.test(name))
    .sort(byCodeUnit);
  const seconds = new Map();
  for (const name of records) {
    const path = join(packageDir, name);
    let record;
    try {
      record = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`${path} is not JSON: ${error.message}`);
    }
    const problem = recordProblem(record);
    if (problem !== null) throw new Error(`${path} ${problem}`);
    for (const [file, value] of Object.entries(record.files)) seconds.set(file, value);
  }
  return { records, seconds };
}

const costTenths = (seconds) => Math.max(1, Math.round(seconds * 10));

export function tenthsAsSeconds(tenths) {
  return (tenths / 10).toFixed(1);
}

export function durationCosts(seconds) {
  const recorded = [...seconds.values()].map(costTenths).sort((a, b) => a - b);
  const fallback = recorded.length === 0 ? 1 : recorded[(recorded.length - 1) >> 1];
  return {
    fallback,
    costOf: (path) => (seconds.has(path) ? costTenths(seconds.get(path)) : fallback),
  };
}

export function partitionByDuration(paths, costOf, cells, firstCellOverhead = 0) {
  const ordered = [...new Set(paths)].sort(byCodeUnit).sort((a, b) => costOf(b) - costOf(a));
  const loads = Array.from({ length: cells }, () => 0);
  loads[0] = firstCellOverhead;
  const shares = Array.from({ length: cells }, () => []);
  for (const path of ordered) {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest] += costOf(path);
    shares[lightest].push(path);
  }
  loads[0] -= firstCellOverhead;
  return { cells: shares, loads };
}
