import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import appConfig from '../../vite.config';

beforeEach(() => {
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubEnv('SENTRY_ENVIRONMENT', undefined);
  vi.stubEnv('VITE_SENTRY_RELEASE', undefined);
  vi.stubEnv('SENTRY_AUTH_TOKEN', undefined);
  vi.stubEnv('SENTRY_ORG', undefined);
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', undefined);
});

afterEach(() => vi.unstubAllEnvs());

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
