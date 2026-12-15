import { describe, expect, test } from 'vitest';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';

describe('Windows child-process console hiding', () => {
  test('option helper forces windowsHide true without mutating the caller options', () => {
    const options = { cwd: '/tmp/project', stdio: 'ignore' as const, windowsHide: false };
    const hidden = withHiddenWindowsConsole(options);

    expect(hidden).toEqual({ cwd: '/tmp/project', stdio: 'ignore', windowsHide: true });
    expect(options.windowsHide).toBe(false);
  });
});
