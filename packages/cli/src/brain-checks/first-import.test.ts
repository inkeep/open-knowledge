import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_IMPORT_PROGRESS_FILE,
  LOCAL_IMPORT_PROGRESS_STALE_MS,
  type LocalImportProgressRecord,
} from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstImportStatus } from './first-import.ts';

const WRITTEN_AT = 1_800_000_000_000;

let folder: string;

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-first-import-')));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

function recordImport(pid: number): void {
  const lockDir = join(folder, 'local');
  mkdirSync(lockDir, { recursive: true });
  const record: LocalImportProgressRecord = {
    formatVersion: 1,
    pid,
    phase: 'importing',
    done: 1,
    total: 2,
    startedAt: WRITTEN_AT,
    updatedAt: WRITTEN_AT,
  };
  writeFileSync(join(lockDir, LOCAL_IMPORT_PROGRESS_FILE), `${JSON.stringify(record)}\n`);
}

test('a first import whose record names a running process is running until the record is older than its freshness window', () => {
  recordImport(process.pid);

  expect(firstImportStatus(folder, WRITTEN_AT)).toBe('running');
  expect(firstImportStatus(folder, WRITTEN_AT + LOCAL_IMPORT_PROGRESS_STALE_MS + 1)).toBe(
    'not-running',
  );
});

test('a first import whose record was left by a process that has exited is not running', async () => {
  const importer = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(importer, 'exit');
  if (importer.pid === undefined) throw new Error('the stand-in importer did not start');
  recordImport(importer.pid);

  expect(firstImportStatus(folder, WRITTEN_AT)).toBe('not-running');
});
