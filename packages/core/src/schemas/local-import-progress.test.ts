import { describe, expect, test } from 'vitest';
import {
  cloudMoveRefusalLines,
  findStartErrorMarker,
  formatStartErrorMarker,
  isLocalImportProgressFresh,
  parseLocalImportProgress,
} from './local-import-progress.ts';

describe('start error marker', () => {
  test('round-trips through noisy stderr and ignores malformed markers', () => {
    const marker = { kind: 'project-database-missing', databasePath: '/x/project.sqlite' } as const;
    const stderr = `warn: something\nOK_START_ERROR {oops}\n${formatStartErrorMarker(marker)}Failed\n`;
    expect(findStartErrorMarker(stderr)).toEqual(marker);
    expect(findStartErrorMarker('Failed to start: ENOENT')).toBeNull();
  });

  test('carries the guidance of a refused project open', () => {
    const marker = {
      kind: 'project-open-elsewhere',
      message: 'The OpenKnowledge project in /b is already open from /a.',
    } as const;
    expect(findStartErrorMarker(formatStartErrorMarker(marker))).toEqual(marker);
    const refused = {
      kind: 'project-open-refused',
      message: 'OpenKnowledge did not open the folder because /b/.ok is a symbolic link.',
    } as const;
    expect(findStartErrorMarker(formatStartErrorMarker(refused))).toEqual(refused);
    expect(
      findStartErrorMarker('OK_START_ERROR {"kind":"project-open-elsewhere","message":""}\n'),
    ).toBeNull();
  });
});

describe('cloud move refusal', () => {
  const brainUrl = 'https://openknowledge.ai/p/acme/handbook';

  test('a moved brain names its Cloud brain', () => {
    expect(cloudMoveRefusalLines({ state: 'converted', projectUrl: brainUrl })).toEqual([
      'This brain moved to OpenKnowledge Cloud, so it no longer starts as a local brain.',
      `Open it in the cloud: ${brainUrl}`,
    ]);
  });

  test('a brain still moving names its Cloud brain and how to finish or stop the move', () => {
    expect(cloudMoveRefusalLines({ state: 'converting', projectUrl: brainUrl })).toEqual([
      'This brain is being moved to OpenKnowledge Cloud, so it cannot start as a local brain right now.',
      `Cloud brain: ${brainUrl}`,
      'Wait for the move to finish in the OpenKnowledge app, or stop the move there.',
    ]);
  });
});

describe('import progress record', () => {
  test('parses only well-formed records and judges freshness by its last update', () => {
    const raw = JSON.stringify({
      formatVersion: 1,
      pid: 7,
      phase: 'verifying',
      done: 1,
      total: 2,
      startedAt: 0,
      updatedAt: 1_000,
    });
    const record = parseLocalImportProgress(raw);
    expect(record?.phase).toBe('verifying');
    expect(parseLocalImportProgress('{"formatVersion":2}')).toBeNull();
    if (!record) throw new Error('expected a record');
    expect(isLocalImportProgressFresh(record, 50_000)).toBe(true);
    expect(isLocalImportProgressFresh(record, 70_000)).toBe(false);
  });
});
