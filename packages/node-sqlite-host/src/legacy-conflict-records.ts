import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Reading = 'held' | 'empty' | 'unrecognized-shape';

export type UnrecognizedRecordReason = 'unreadable' | 'invalid-json' | 'unrecognized-shape';

export type UnrecognizedRecordReport = (
  file: string,
  reason: UnrecognizedRecordReason,
  error?: unknown,
) => void;

export function hasLegacyConflictRecords(
  localDir: string,
  onUnrecognized: UnrecognizedRecordReport = () => undefined,
): boolean {
  const ledger = holdsRecords(localDir, 'conflicts.json', conflictLedgerRecords, onUnrecognized);
  const durability = holdsRecords(
    localDir,
    'stale-external-writes.json',
    staleExternalWriteRecords,
    onUnrecognized,
  );
  return ledger || durability;
}

function holdsRecords(
  localDir: string,
  file: string,
  read: (value: unknown) => Reading,
  onUnrecognized: UnrecognizedRecordReport,
): boolean {
  let text: string;
  try {
    text = readFileSync(join(localDir, file), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    onUnrecognized(file, 'unreadable', error);
    return true;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    onUnrecognized(file, 'invalid-json', error);
    return true;
  }
  const reading = read(value);
  if (reading === 'unrecognized-shape') onUnrecognized(file, reading);
  return reading !== 'empty';
}

function conflictLedgerRecords(value: unknown): Reading {
  if (!isRecord(value) || !Array.isArray(value.conflicts)) return 'unrecognized-shape';
  return value.conflicts.length > 0 ? 'held' : 'empty';
}

function staleExternalWriteRecords(value: unknown): Reading {
  if (!isRecord(value) || !isRecord(value.branches)) return 'unrecognized-shape';
  let held = false;
  for (const records of Object.values(value.branches)) {
    if (!Array.isArray(records)) return 'unrecognized-shape';
    for (const record of records) {
      if (!isRecord(record)) return 'unrecognized-shape';
      if (record.staleExternalWrite !== undefined) held = true;
    }
  }
  return held ? 'held' : 'empty';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
