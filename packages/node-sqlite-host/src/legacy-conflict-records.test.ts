import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  hasLegacyConflictRecords,
  type UnrecognizedRecordReason,
} from './legacy-conflict-records.ts';

let localDir: string;

beforeEach(() => {
  localDir = mkdtempSync(join(tmpdir(), 'ok-legacy-conflicts-'));
});
afterEach(() => {
  rmSync(localDir, { recursive: true, force: true });
});

function write(name: 'conflicts.json' | 'stale-external-writes.json', content: unknown): void {
  writeFileSync(
    join(localDir, name),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

const ledgerEntry = {
  kind: 'reconcile',
  file: 'notes/a.md',
  reason: 'stale-external-write',
  stages: { base: 'base', ours: 'mine', theirs: 'outside' },
};
const displacedOnly = {
  documentPath: 'notes/a',
  acknowledgedContent: 'base',
  displacedVersions: [{ content: 'older' }],
};

test.each<[string, () => void, [string, UnrecognizedRecordReason][]]>([
  [
    'a ledger entry',
    () => write('conflicts.json', { version: 1, branch: 'main', conflicts: [ledgerEntry] }),
    [],
  ],
  [
    'a stale external write',
    () =>
      write('stale-external-writes.json', {
        version: 1,
        branches: { main: [{ ...displacedOnly, staleExternalWrite: { retainedContent: '' } }] },
      }),
    [],
  ],
  [
    'a corrupt ledger',
    () => write('conflicts.json', '{"conflicts": ['),
    [['conflicts.json', 'invalid-json']],
  ],
  [
    'a corrupt durability record',
    () => write('stale-external-writes.json', 'not json'),
    [['stale-external-writes.json', 'invalid-json']],
  ],
  [
    'a ledger of another shape',
    () => write('conflicts.json', { version: 1, entries: [] }),
    [['conflicts.json', 'unrecognized-shape']],
  ],
  [
    'a durability record of another shape',
    () => write('stale-external-writes.json', { version: 1, branches: { main: 'x' } }),
    [['stale-external-writes.json', 'unrecognized-shape']],
  ],
  [
    'an unreadable ledger',
    () => mkdirSync(join(localDir, 'conflicts.json')),
    [['conflicts.json', 'unreadable']],
  ],
])('%s counts as saved conflicts', (_name, arrange, reported) => {
  arrange();
  const reports: [string, UnrecognizedRecordReason][] = [];
  expect(hasLegacyConflictRecords(localDir, (file, reason) => reports.push([file, reason]))).toBe(
    true,
  );
  expect(reports).toEqual(reported);
});

test.each([
  ['neither file', () => undefined],
  [
    'a resolved ledger',
    () => write('conflicts.json', { version: 1, branch: 'main', conflicts: [] }),
  ],
  [
    'a drained durability record',
    () => write('stale-external-writes.json', { version: 1, branches: {} }),
  ],
  [
    'a durability record holding only displaced versions',
    () => write('stale-external-writes.json', { version: 1, branches: { main: [displacedOnly] } }),
  ],
])('%s does not count', (_name, arrange) => {
  arrange();
  const reports: unknown[] = [];
  expect(hasLegacyConflictRecords(localDir, (...report) => reports.push(report))).toBe(false);
  expect(reports).toEqual([]);
});

test('reading the saved conflicts leaves both files byte-identical and in place', () => {
  write('conflicts.json', { version: 1, branch: 'feature', conflicts: [ledgerEntry] });
  write('stale-external-writes.json', {
    version: 1,
    branches: { other: [{ ...displacedOnly, staleExternalWrite: { retainedContent: 'mine' } }] },
  });
  const before = ['conflicts.json', 'stale-external-writes.json'].map((name) => ({
    bytes: readFileSync(join(localDir, name)),
    mtimeMs: statSync(join(localDir, name)).mtimeMs,
  }));
  expect(hasLegacyConflictRecords(localDir)).toBe(true);
  expect(
    ['conflicts.json', 'stale-external-writes.json'].map((name) => ({
      bytes: readFileSync(join(localDir, name)),
      mtimeMs: statSync(join(localDir, name)).mtimeMs,
    })),
  ).toEqual(before);
});
