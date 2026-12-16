import { describe, expect, test } from 'vitest';
import { getLocalDir, resolveLockDir } from './paths.ts';

describe('resolveLockDir', () => {
  test('resolves the local runtime directory for the content folder', () => {
    expect(resolveLockDir('/tmp/project')).toBe(getLocalDir('/tmp/project'));
  });
});
