import { expect, test } from 'vitest';
import { scrubbedGitEnvironment } from './git-child-process.ts';

function scrubOn(platform: NodeJS.Platform) {
  const previous = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return scrubbedGitEnvironment(
      {
        Home: 'home',
        PROGRAMDATA: 'shared',
        COMSPEC: 'shell',
        xdg_config_home: 'config',
        pAtH: 'tools',
        gIt_TeRmInAl_PrOmPt: '1',
        GIT_CONFIG_COUNT: '1',
        OTHER: 'private',
      },
      false,
    );
  } finally {
    Object.defineProperty(process, 'platform', { value: previous });
  }
}

test('Windows matches only allowed Git environment names regardless of casing', () => {
  const env = scrubOn('win32');
  expect(env).toMatchObject({
    HOME: 'home',
    ProgramData: 'shared',
    ComSpec: 'shell',
    XDG_CONFIG_HOME: 'config',
    PATH: 'tools',
    GIT_TERMINAL_PROMPT: '0',
  });
  expect(Object.keys(env)).not.toContain('gIt_TeRmInAl_PrOmPt');
  expect(env.GIT_CONFIG_COUNT).toBeUndefined();
  expect(env.OTHER).toBeUndefined();
});

test('Unix keeps environment names case-sensitive', () => {
  const env = scrubOn('linux');
  expect(env.PATH).toBe('');
  expect(Object.values(env)).not.toContain('home');
  expect(Object.values(env)).not.toContain('config');
});
