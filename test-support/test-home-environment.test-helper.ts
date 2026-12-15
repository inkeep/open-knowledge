import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function testHomeEnvironment({
  home,
  environment,
  launchingHome = homedir(),
}: {
  home: string;
  environment: NodeJS.ProcessEnv;
  launchingHome?: string;
}): NodeJS.ProcessEnv {
  const preload = pathToFileURL(
    join(dirname(fileURLToPath(import.meta.url)), 'test-account-home.test-helper.ts'),
  );
  preload.searchParams.set('home', home);
  const option = `--import=${preload.href}`;
  const nodeOptions = environment.NODE_OPTIONS;
  const browserCacheRoot =
    process.platform === 'darwin'
      ? join(launchingHome, 'Library', 'Caches')
      : process.platform === 'win32'
        ? environment.LOCALAPPDATA || join(launchingHome, 'AppData', 'Local')
        : environment.XDG_CACHE_HOME || join(launchingHome, '.cache');
  const nativeEnvironment: NodeJS.ProcessEnv = {
    ...environment,
    COREPACK_HOME:
      environment.COREPACK_HOME ??
      join(
        environment.XDG_CACHE_HOME ??
          environment.LOCALAPPDATA ??
          join(launchingHome, process.platform === 'win32' ? 'AppData/Local' : '.cache'),
        'node/corepack',
      ),
    PLAYWRIGHT_BROWSERS_PATH:
      environment.PLAYWRIGHT_BROWSERS_PATH ?? join(browserCacheRoot, 'ms-playwright'),
    HOME: home,
    USERPROFILE: home,
    NODE_OPTIONS: nodeOptions?.split(/\s+/).includes(option)
      ? nodeOptions
      : [nodeOptions, option].filter((value) => value !== undefined && value !== '').join(' '),
  };
  if (process.platform === 'win32') {
    nativeEnvironment.APPDATA = join(home, 'AppData', 'Roaming');
    nativeEnvironment.LOCALAPPDATA = join(home, 'AppData', 'Local');
    mkdirSync(nativeEnvironment.APPDATA, { recursive: true });
    mkdirSync(nativeEnvironment.LOCALAPPDATA, { recursive: true });
  }
  return nativeEnvironment;
}
