import { describe, expect, test } from 'vitest';
import {
  readStoredBrainKeys,
  readStoredBrainRecord,
  writeStoredBrainKeys,
} from './stored-brain-keys.ts';

const PAIRS = { projectUrl: 'brainUrl', projectDir: 'brainDir' } as const;

describe('stored brain keys', () => {
  test('a record written by an earlier version reads unchanged', () => {
    expect(readStoredBrainKeys({ projectUrl: 'u', folder: '/f' }, PAIRS)).toEqual({
      projectUrl: 'u',
      folder: '/f',
    });
  });

  test('a record written under brain keys reads under the earlier keys, and the brain key wins', () => {
    expect(readStoredBrainKeys({ brainUrl: 'u', brainDir: '/d', folder: '/f' }, PAIRS)).toEqual({
      projectUrl: 'u',
      projectDir: '/d',
      folder: '/f',
    });
    expect(readStoredBrainRecord({ brainUrl: 'new', projectUrl: 'old' }, PAIRS)).toEqual({
      projectUrl: 'new',
    });
  });

  test('a value that is not a record is left as it is', () => {
    expect(readStoredBrainKeys(['u'], PAIRS)).toEqual(['u']);
    expect(readStoredBrainKeys(null, PAIRS)).toBeNull();
    expect(readStoredBrainRecord('u', PAIRS)).toBeUndefined();
  });

  test('a record that already carries both keys is written with the two spellings agreeing', () => {
    expect(
      writeStoredBrainKeys({ projectUrl: 'current', brainUrl: 'stale', folder: '/f' }, PAIRS),
    ).toEqual({ projectUrl: 'current', brainUrl: 'current', folder: '/f' });
    expect(writeStoredBrainKeys({ brainUrl: 'stale', folder: '/f' }, PAIRS)).toEqual({
      folder: '/f',
    });
  });

  test('a shared file is written under both keys, so an earlier version still reads it', () => {
    expect(writeStoredBrainKeys({ projectUrl: 'u', folder: '/f' }, PAIRS)).toEqual({
      projectUrl: 'u',
      brainUrl: 'u',
      folder: '/f',
    });
  });
});
