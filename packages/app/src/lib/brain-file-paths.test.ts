import { describe, expect, test } from 'vitest';
import { joinBrainPath } from './brain-paths';

describe('joinBrainPath', () => {
  test('POSIX: joins with forward slash', () => {
    expect(joinBrainPath('/Users/tester/repo', 'specs/foo/SPEC.md', '/')).toBe(
      '/Users/tester/repo/specs/foo/SPEC.md',
    );
  });

  test('POSIX: trims trailing slash on contentDir', () => {
    expect(joinBrainPath('/Users/tester/repo/', 'specs/foo.md', '/')).toBe(
      '/Users/tester/repo/specs/foo.md',
    );
  });

  test('Windows: rewrites POSIX-form relative path to backslashes', () => {
    expect(joinBrainPath('C:\\repo', 'specs/foo/SPEC.md', '\\')).toBe(
      'C:\\repo\\specs\\foo\\SPEC.md',
    );
  });

  test('Windows: trims trailing backslash on contentDir', () => {
    expect(joinBrainPath('C:\\repo\\', 'specs/foo.md', '\\')).toBe('C:\\repo\\specs\\foo.md');
  });

  test('POSIX: preserves literal backslash inside a relative path segment', () => {
    expect(joinBrainPath('/home/a', 'weird\\name.md', '/')).toBe('/home/a/weird\\name.md');
  });
});
