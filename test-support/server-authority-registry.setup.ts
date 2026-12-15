import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import {
  releaseTestAuthorityRegistry,
  testAuthorityRegistryPath,
} from './server-authority-registry.test-helper.ts';

const home = join(dirname(testAuthorityRegistryPath), `home-${randomUUID()}`);
if (process.env.COREPACK_HOME === undefined) {
  process.env.COREPACK_HOME = join(
    process.env.XDG_CACHE_HOME ??
      process.env.LOCALAPPDATA ??
      join(homedir(), process.platform === 'win32' ? 'AppData/Local' : '.cache'),
    'node/corepack',
  );
}
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Caches')
    : process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
  'ms-playwright',
);
process.env.HOME = home;
process.env.USERPROFILE = home;

beforeAll(() => {
  mkdirSync(home, { recursive: true });
});

afterAll(releaseTestAuthorityRegistry);
