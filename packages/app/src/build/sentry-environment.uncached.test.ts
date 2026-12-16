import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import appConfig, { browserSentryConfig } from '../../vite.config';

beforeEach(() => {
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubEnv('SENTRY_ENVIRONMENT', undefined);
  vi.stubEnv('VITE_SENTRY_RELEASE', undefined);
  vi.stubEnv('SENTRY_AUTH_TOKEN', undefined);
  vi.stubEnv('SENTRY_ORG', undefined);
  vi.stubEnv('OK_SENTRY_BROWSER_MAPS_DIR', undefined);
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', undefined);
});

afterEach(() => vi.unstubAllEnvs());

async function buildBrowserFixture(failure?: 'blocked-directory' | 'missing-map') {
  const root = await mkdtemp(join(tmpdir(), 'ok-sentry-browser-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'sentry');
  if (failure === 'blocked-directory') {
    await mkdir(stage);
    await writeFile(join(stage, 'assets'), 'occupied');
  }
  vi.stubEnv('OK_SENTRY_BROWSER_MAPS_DIR', stage);
  vi.stubEnv('VITE_SENTRY_RELEASE', 'test-release');
  await writeFile(join(root, 'entry.js'), "globalThis.run = () => import('./lazy.js')");
  await writeFile(join(root, 'lazy.js'), "throw new Error('synthetic failure')");
  const config = browserSentryConfig({ mode: 'production', command: 'build' });
  await build({
    ...config,
    root,
    configFile: false,
    envDir: false,
    logLevel: 'silent',
    build: {
      ...config.build,
      sourcemap: failure === 'missing-map' ? 'inline' : config.build?.sourcemap,
      rolldownOptions: { input: join(root, 'entry.js') },
    },
  });
  const assets = join(root, 'dist/assets');
  const scripts = (await readdir(assets)).filter((file) => file.endsWith('.js'));
  return { assets, scripts, stage };
}

test('stages the shipped entry and lazy chunk with matching hidden Sentry maps offline', async () => {
  const { assets, scripts, stage } = await buildBrowserFixture();
  expect(scripts).toHaveLength(2);
  for (const file of scripts) {
    const shipped = await readFile(join(assets, file), 'utf8');
    const staged = join(stage, 'assets', file);
    expect(await readFile(staged, 'utf8')).toBe(shipped);
    const map = z
      .object({ debugId: z.uuid(), sourcesContent: z.array(z.string()).min(1) })
      .parse(JSON.parse(await readFile(`${staged}.map`, 'utf8')));
    expect(shipped).toContain(`sentry-dbid-${map.debugId}`);
    expect(shipped).toContain(`//# debugId=${map.debugId}`);
    expect(shipped).not.toContain('sourceMappingURL=');
  }
});

test.each([
  ['blocked-directory', /^::warning::Failed to stage .*mkdir EEXIST/],
  ['missing-map', /^::warning::Skipping missing .*copyfile ENOENT/],
] as const)('reports %s in Actions and still builds the browser', async (failure, warning) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const { scripts, stage } = await buildBrowserFixture(failure);
  expect(scripts).toHaveLength(2);
  const messages = log.mock.calls.map(([message]) => message);
  for (const file of scripts) {
    const message = messages.find((line) => line.includes(file));
    expect(message).toMatch(warning);
    expect(message).not.toContain(stage);
  }
});

test('only a browser build with both a DSN and a staging directory generates offline maps', () => {
  const buildConfig = { mode: 'production', command: 'build' } as const;
  expect(appConfig(buildConfig).build?.sourcemap).toBeFalsy();
  vi.stubEnv('OK_SENTRY_BROWSER_MAPS_DIR', 'sentry');
  expect(appConfig(buildConfig).build?.sourcemap).toBe('hidden');
  vi.stubEnv('VITE_SENTRY_DSN', '');
  expect(appConfig(buildConfig).build?.sourcemap).toBeFalsy();
});

test.each(['local', 'staging', 'production'])(
  'exposes the standard Sentry environment %s to the browser',
  (environment) => {
    vi.stubEnv('SENTRY_ENVIRONMENT', environment);
    const configuration = appConfig({ mode: 'production', command: 'build' });
    expect(configuration.define?.['import.meta.env.VITE_SENTRY_ENVIRONMENT']).toBe(
      JSON.stringify(environment),
    );
  },
);

test('an unset environment leaves the SDK default intact', () => {
  const configuration = appConfig({ mode: 'production', command: 'build' });
  expect(configuration.define).not.toHaveProperty('import.meta.env.VITE_SENTRY_ENVIRONMENT');
});

test('the development server defaults its Sentry environment to local', () => {
  const configuration = appConfig({ mode: 'development', command: 'serve' });
  expect(configuration.define?.['import.meta.env.VITE_SENTRY_ENVIRONMENT']).toBe('"local"');
});

test('unsupported environment values fail the build configuration', () => {
  vi.stubEnv('SENTRY_ENVIRONMENT', 'preview');
  expect(() => appConfig({ mode: 'production', command: 'build' })).toThrow();
});

test('uses only an explicitly provided browser release', () => {
  vi.stubEnv('GITHUB_SHA', 'unused-github-commit');
  const withoutRelease = appConfig({ mode: 'production', command: 'build' });
  expect(withoutRelease.define).not.toHaveProperty('import.meta.env.VITE_SENTRY_RELEASE');
  vi.stubEnv('VITE_SENTRY_RELEASE', 'browser-release');
  const withRelease = appConfig({ mode: 'production', command: 'build' });
  expect(withRelease.define?.['import.meta.env.VITE_SENTRY_RELEASE']).toBe('"browser-release"');
});

test.each(['0', '0.25', '1', ''])('accepts the trace sample rate %j', (rate) => {
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', rate);
  expect(() => appConfig({ mode: 'production', command: 'build' })).not.toThrow();
});

test.each(['1.5', '10%', '0,1', '-0.1'])('fails the build for the trace sample rate %j', (rate) => {
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', rate);
  expect(() => appConfig({ mode: 'production', command: 'build' })).toThrow(
    'VITE_SENTRY_TRACES_SAMPLE_RATE',
  );
});
