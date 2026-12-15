import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import { AdmissionReplicaRetentionError } from './admission-retention.ts';
import { createFolderFailureReporter } from './folder-diagnostics.ts';
import { createDaemonLogger } from './logger.ts';

test.each([
  [{ code: 'ENOSPC' }, 'storage-full'],
  [{ code: 'EROFS' }, 'read-only'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 13 }, 'storage-full'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 264 }, 'read-only'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 5 }, 'store-locked'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 6 }, 'store-locked'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 778 }, 'storage-io'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 26 }, 'store-corrupt'],
  [{ code: 'EACCES' }, 'permission-denied'],
  [{ code: 'SYNTHETIC-PRIVATE-UNKNOWN' }, 'unknown'],
] as const)('retention classifies %j without exposing native detail', (metadata, category) => {
  const cause = Object.assign(
    new Error('SYNTHETIC-PRIVATE /synthetic-private/recovery.db'),
    metadata,
  );
  const error = new AdmissionReplicaRetentionError(cause);
  expect(error.category).toBe(category);
  expect(error.cause).toBe(cause);
  expect(error.message).not.toContain('SYNTHETIC-PRIVATE');
});

test('a real read-only recovery database supplies a finite retention category', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ok-retention-readonly-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'recovery.db');
  const writable = new DatabaseSync(path);
  writable.exec('CREATE TABLE synthetic_replica (value TEXT)');
  writable.close();
  const readonly = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => readonly.close());
  let cause: unknown;
  try {
    readonly.exec("INSERT INTO synthetic_replica VALUES ('synthetic')");
  } catch (error) {
    cause = error;
  }
  expect(cause).toMatchObject({ code: 'ERR_SQLITE_ERROR' });
  if (!(cause instanceof Error)) throw new Error('The read-only write must fail');
  const error = new AdmissionReplicaRetentionError(cause);
  expect(error.category).toBe('read-only');
  expect(error.cause).toBe(cause);
});

test('retention diagnostic categories have independent bounded slots and omit private details', () => {
  let serialized = '';
  const report = createFolderFailureReporter(
    createDaemonLogger('retention-diagnostics-test', {
      level: 'warn',
      destination: {
        write: (chunk: string) => {
          serialized += chunk;
        },
      },
    }),
  );
  for (let repeat = 0; repeat < 3; repeat++) {
    for (const code of ['ENOSPC', 'EROFS', 'SYNTHETIC-PRIVATE-UNKNOWN']) {
      report(
        'retention',
        Object.assign(new Error('SYNTHETIC-PRIVATE /private/recovery.db'), { code }),
      );
    }
    report(
      'retention',
      Object.assign(new Error('SYNTHETIC-PRIVATE'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    );
    report(
      'cleanup-custody',
      Object.assign(new Error('SYNTHETIC-PRIVATE /private/cleanup'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 26,
      }),
    );
    for (const step of ['cleanup-watcher', 'cleanup-custody'] as const)
      report(
        step,
        Object.assign(new Error('SYNTHETIC-PRIVATE /private/cleanup'), { code: 'EROFS' }),
      );
  }
  const rows = serialized
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(
    rows
      .filter((row) => row.event === 'folder.retention-unavailable')
      .map((row) => row.cause)
      .sort(),
  ).toEqual(['ENOSPC', 'EROFS', 'store-locked', 'unknown']);
  expect(
    rows
      .filter((row) => row.event.startsWith('folder.cleanup-'))
      .map((row) => [row.event, row.cause]),
  ).toEqual([
    ['folder.cleanup-custody-unavailable', 'store-corrupt'],
    ['folder.cleanup-watcher-unavailable', 'EROFS'],
    ['folder.cleanup-custody-unavailable', 'EROFS'],
  ]);
  expect(serialized).not.toContain('SYNTHETIC-PRIVATE');
  expect(serialized).not.toContain('/private/recovery.db');
});

test.each([
  ['registration', 'ENOSPC', 'ENOSPC'],
  ['cleanup-watcher', 'ENOSPC', 'ENOSPC'],
  ['cleanup-watcher', 'EMFILE', 'EMFILE'],
  ['cleanup-scan', 'ENFILE', 'ENFILE'],
  ['cleanup-custody', 'ENOSPC', 'ENOSPC'],
  ['retention', 'ENOSPC', 'ENOSPC'],
  ['retention-status', 'ENFILE', 'ENFILE'],
] as const)('folder %s classifies %s without private detail', (kind, code, cause) => {
  const lines: string[] = [];
  const report = createFolderFailureReporter(
    createDaemonLogger('folder-diagnostics-test', {
      level: 'warn',
      destination: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    }),
  );
  const error = Object.assign(new Error('SYNTHETIC-PRIVATE /private/watcher'), { code });
  report(kind, error);
  report(kind, error);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? '')).toMatchObject({ event: `folder.${kind}-unavailable`, cause });
  expect(lines.join('')).not.toContain('SYNTHETIC-PRIVATE');
  expect(lines.join('')).not.toContain('/private/watcher');
});
