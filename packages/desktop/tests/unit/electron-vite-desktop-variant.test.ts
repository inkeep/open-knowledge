import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile } from 'electron-vite';
import { afterEach, describe, expect, test, vi } from 'vitest';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function bundledVariants(command: 'build' | 'serve'): Promise<unknown[]> {
  const { config } = await loadConfigFromFile(
    { command, mode: command === 'serve' ? 'development' : 'production' },
    resolve(desktopRoot, 'electron.vite.config.ts'),
    desktopRoot,
  );
  return [
    config.main?.define?.__OK_DESKTOP_VARIANT__,
    config.preload?.define?.__OK_DESKTOP_VARIANT__,
  ];
}

describe('the desktop variant the bundle carries', () => {
  afterEach(() => vi.unstubAllEnvs());

  test('a run from source with no variant named builds the Cloud variant', async () => {
    vi.stubEnv('OK_DESKTOP_VARIANT', undefined);
    expect(await bundledVariants('serve')).toEqual(['"cloud"', '"cloud"']);
  });

  test('a build with no variant named keeps the shared default', async () => {
    vi.stubEnv('OK_DESKTOP_VARIANT', undefined);
    vi.stubEnv('OK_CLOUD_ORIGIN', 'https://build.example');
    expect(await bundledVariants('build')).toEqual(['"stable"', '"stable"']);
  });

  test('a missing origin blocks distribution while an isolated QA build keeps Beta', async () => {
    vi.stubEnv('OK_DESKTOP_VARIANT', 'beta');
    vi.stubEnv('BUILD_VERSION', undefined);
    vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
    vi.stubEnv('OK_DESKTOP_BUILD_PURPOSE', 'distribution');
    await expect(bundledVariants('build')).rejects.toThrow('OK_CLOUD_ORIGIN');
    vi.stubEnv('OK_DESKTOP_BUILD_PURPOSE', 'isolated-qa');
    expect(await bundledVariants('build')).toEqual(['"beta"', '"beta"']);
  });

  test('a run from source builds the variant it names', async () => {
    vi.stubEnv('OK_DESKTOP_VARIANT', 'beta');
    expect(await bundledVariants('serve')).toEqual(['"beta"', '"beta"']);
  });
});
