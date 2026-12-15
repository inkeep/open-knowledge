import { readFileSync } from 'node:fs';
import { isLocalImportProgressFresh, parseLocalImportProgress } from '@inkeep/openknowledge-core';
import { importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import { isProcessAlive } from '@inkeep/openknowledge-server';

export type FirstImportStatus = 'running' | 'not-running' | 'unreadable';

function isNothingThere(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export function firstImportStatus(
  brainDirectory: string,
  now: number = Date.now(),
): FirstImportStatus {
  let raw: string;
  try {
    raw = readFileSync(importProgressPath(brainDirectory), 'utf8');
  } catch (error) {
    return isNothingThere(error) ? 'not-running' : 'unreadable';
  }
  const record = parseLocalImportProgress(raw);
  if (record === null) return 'unreadable';
  return isLocalImportProgressFresh(record, now) && isProcessAlive(record.pid)
    ? 'running'
    : 'not-running';
}
