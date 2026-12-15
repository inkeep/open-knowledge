import { describe, expect, test } from 'vitest';
import { getLocalDir, resolveLockDir } from './paths.ts';

describe('resolveLockDir', () => {
  test('returns <contentDir>/.openknowledge/local', () => {
    expect(resolveLockDir('/tmp/project')).toBe(getLocalDir('/tmp/project'));
  });
});
