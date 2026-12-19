import { expect, test } from 'vitest';
import { localEndpointContract } from './contract.ts';

const { get, update } = localEndpointContract.device.brains.settings;
const problem = { file: 'settings.yml', message: 'Invalid YAML', line: 2, column: 3 };
const chosen = {
  value: true,
  source: 'chosen',
  capabilities: { change: { allowed: true, reasons: [] } },
};
const denied = { change: { allowed: false, reasons: ['settings_unreadable'] } };
const blocked = { ...chosen, capabilities: denied };
const fallback = { ...blocked, value: false, source: 'unreadable' };

function answer(row: unknown) {
  return { settings: { 'files.showHidden': row } };
}

test.each([
  ['a chosen value behind an alias', answer({ ...blocked, problem }), true],
  [
    'a new source and reason',
    answer({
      ...chosen,
      source: 'future',
      capabilities: { change: { allowed: false, reasons: ['future'] }, futureAction: {} },
    }),
    true,
  ],
  ['a file reason without a group problem', answer(blocked), false],
  ['a problem without a file reason', answer({ ...chosen, problem }), false],
  ['a null problem', answer({ ...chosen, problem: null }), false],
  ['an unreadable row without a file error', answer(fallback), false],
  [
    'an inconsistent denial',
    answer({ ...chosen, capabilities: { change: { allowed: false, reasons: [] } } }),
    false,
  ],
  [
    'a reason on an allowed change',
    answer({ ...chosen, capabilities: { change: { allowed: true, reasons: ['future'] } } }),
    false,
  ],
  ['a missing action', answer({ ...chosen, capabilities: {} }), false],
] as const)('device brain reads and updates validate %s', (_case, value, valid) => {
  for (const procedure of [get, update]) {
    expect(procedure['~orpc'].outputSchemas[0].safeParse(value).success).toBe(valid);
  }
});

test('only reads can give defaults with a single whole-file error', () => {
  const read = get['~orpc'].outputSchemas[0];
  const change = update['~orpc'].outputSchemas[0];
  for (const settings of [{}, answer(fallback).settings]) {
    expect(read.safeParse({ settings, unreadable: problem }).success).toBe(true);
    expect(change.safeParse({ settings, unreadable: problem }).success).toBe(false);
  }
  for (const row of [
    { ...fallback, problem },
    { ...fallback, source: 'default' },
    { ...fallback, capabilities: chosen.capabilities },
  ]) {
    expect(read.safeParse({ ...answer(row), unreadable: problem }).success).toBe(false);
  }
});
