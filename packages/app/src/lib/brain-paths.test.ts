import { describe, expect, test } from 'vitest';
import { isContentDirSafe, relativeToBrain } from './brain-paths';

describe('isContentDirSafe', () => {
  test.each([
    ['', true],
    ['.', true],
    ['docs', true],
    ['docs/api', true],
    ['a/b/c/d', true],
    ['./docs', true],
  ])('safe: %s → %s', (input, expected) => {
    expect(isContentDirSafe(input)).toBe(expected);
  });

  test.each([
    ['..', false],
    ['../escape', false],
    ['docs/../..', false],
    ['../sibling', false],
    ['/abs/path', false],
    ['C:/win', false],
  ])('rejected: %s → %s', (input, expected) => {
    expect(isContentDirSafe(input)).toBe(expected);
  });

  test('depth-0 with dotdot rejected', () => {
    expect(isContentDirSafe('docs/../docs/../..')).toBe(false);
  });

  test('balanced traversal stays safe', () => {
    expect(isContentDirSafe('docs/../api')).toBe(true);
  });
});

describe('relativeToBrain', () => {
  test('picked === brainDir resolves to "."', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj')).toBe('.');
  });

  test('picked inside brainDir returns the relative tail', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs')).toBe('docs');
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs/api')).toBe('docs/api');
  });

  test('trailing slashes on either side are tolerated', () => {
    expect(relativeToBrain('/users/me/proj/', '/users/me/proj/docs')).toBe('docs');
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs/')).toBe('docs');
  });

  test('escape returns null', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/other')).toBe(null);
    expect(relativeToBrain('/users/me/proj', '/etc')).toBe(null);
  });

  test('prefix-matching is segment-aware (no /proj-other false-positive)', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj-other/docs')).toBe(null);
  });

  test('windows backslash paths normalize for cross-platform comparison', () => {
    expect(relativeToBrain('C:\\users\\me\\proj', 'C:\\users\\me\\proj\\docs')).toBe('docs');
  });
});
