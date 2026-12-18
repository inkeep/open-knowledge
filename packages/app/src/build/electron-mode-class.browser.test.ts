import { afterEach, describe, expect, test, vi } from 'vitest';
import script from '../../prepaint/app-prepaint.js?raw';

const PLATFORMS = ['darwin', 'win32', 'linux', undefined] as const;
const THEME_STATES = [
  { theme: 'dark', osDark: false, dark: true },
  { theme: 'light', osDark: true, dark: false },
  { theme: 'system', osDark: true, dark: true },
  { theme: 'system', osDark: false, dark: false },
] as const;
const CASES = PLATFORMS.flatMap((platform) =>
  THEME_STATES.map((state) => ({ ...state, platform, surface: platform ?? 'web' })),
);

describe('desktop pre-paint classes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.className = '';
    document.body.className = '';
    localStorage.clear();
  });

  test.each(CASES)(
    'paints $surface under the $theme theme with a dark OS preference $osDark',
    ({ platform, theme, osDark, dark }) => {
      if (platform) vi.stubGlobal('okDesktop', { platform });
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: osDark && query.includes('dark'),
      }));
      localStorage.setItem('ok-theme-v1', theme);
      new Function(script)();
      const expected = [
        ...(dark ? ['dark'] : []),
        ...(platform ? ['electron-mode', `electron-platform-${platform}`] : []),
      ];
      expect([...document.documentElement.classList].sort()).toEqual(expected.sort());
      expect(document.body.classList.contains('electron-mode')).toBe(false);
    },
  );
});
