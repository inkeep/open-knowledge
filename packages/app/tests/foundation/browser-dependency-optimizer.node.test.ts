import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from 'vite';
import { describe, expect, test, vi } from 'vitest';
import {
  dependencyReloadGuard,
  EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE,
} from './browser-dependency-optimizer';
import { BROWSER_FIXTURE_ORDER_ENV } from './browser-fixture-run';
import { BROWSER_RENDERER_INCLUDES } from './browser-renderer-includes.generated';
import { CHROMIUM_GC_FORCE_ENV, CHROMIUM_GC_THRESHOLD_ENV } from './chromium-gc-launch-env';
import unlistedPackage from './fixtures/dependency-reload/unlisted-package/package.json';

test('the unlisted reload fixture stays outside the browser optimizer includes', () => {
  expect(
    [...BROWSER_RENDERER_INCLUDES, ...EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE],
    'Give the unlisted control a fixture dependency that renderer source does not import and the explicit list does not include. Update the fixture package and its import together.',
  ).not.toContain(unlistedPackage.name);
});

describe('dependency reload guard', () => {
  test.each([
    ['dependency', '@codemirror/legacy-modes/mode/cobol'],
    ['dependencies', '@base-ui/react/radio-group, @base-ui/react/toggle'],
  ])('names the IDs from Vite’s "%s optimized" output', async (label, ids) => {
    const { logger } = await resolveConfig(
      { configFile: false, logLevel: 'silent', plugins: [dependencyReloadGuard()] },
      'serve',
    );

    expect(() => logger.info(`${label} optimized: ${ids}`)).not.toThrow();
    assert.throws(
      () => logger.info('optimized dependencies changed. reloading'),
      (error) => {
        assert(error instanceof Error);
        for (const id of ids.split(', ')) expect(error.message).toContain(id);
        expect(error.message).toMatch(/reload/i);
        expect(error.message).toContain(
          'node scripts/check-browser-optimizer-includes.mjs --write',
        );
        return true;
      },
    );
  });
});

test.for(['../../vitest.browser.config.ts', './fixtures/vitest.browser-fixture.config.ts'])(
  '%s pre-bundles the renderer imports and explicit dependencies',
  async (file, { onTestFinished }) => {
    onTestFinished(() => vi.unstubAllEnvs());
    vi.stubEnv(CHROMIUM_GC_FORCE_ENV, '1');
    vi.stubEnv(CHROMIUM_GC_THRESHOLD_ENV, '100000');
    vi.stubEnv(BROWSER_FIXTURE_ORDER_ENV, 'dependency-reload-listed.fixture.ts');
    const config = await resolveConfig(
      {
        root: fileURLToPath(new URL('../../', import.meta.url)),
        configFile: fileURLToPath(new URL(file, import.meta.url)),
      },
      'serve',
      'test',
    );
    expect(config.optimizeDeps.include).toEqual(
      expect.arrayContaining([
        ...BROWSER_RENDERER_INCLUDES,
        ...EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE,
        '@codemirror/legacy-modes/mode/toml',
      ]),
    );
  },
);
