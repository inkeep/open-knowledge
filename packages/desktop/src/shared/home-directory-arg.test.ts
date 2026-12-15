import { describe, expect, test } from 'vitest';
import { homeDirectoryArg, homeDirectoryOf } from './home-directory-arg.ts';

describe('the home directory a window is started with', () => {
  test.each(['/Users/someone', '/home/some one', 'C:\\Users\\someone'])(
    'reads back the directory it was given (%s)',
    (home) => {
      expect(homeDirectoryOf(['--ok-window-kind=main', homeDirectoryArg(home)])).toBe(home);
    },
  );

  test('a window started without one, or with an empty one, reads none', () => {
    expect(homeDirectoryOf(['--ok-window-kind=main'])).toBeUndefined();
    expect(homeDirectoryOf([homeDirectoryArg('')])).toBeUndefined();
  });
});
