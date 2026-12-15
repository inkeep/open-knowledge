import { fileURLToPath } from 'node:url';
import {
  defineConfig,
  type TestProjectInlineConfiguration,
  type ViteUserConfig,
} from 'vitest/config';
import appConfig from './packages/app/vitest.config.ts';
import cliConfig from './packages/cli/vitest.config.ts';
import coreConfig from './packages/core/vitest.config.ts';
import desktopConfig from './packages/desktop/vitest.config.ts';
import serverConfig from './packages/server/vitest.config.ts';
import { UNCACHED_TEST_GLOBS, UNCACHED_TIER_CONFIG } from './test-support/uncached-tier.ts';
import { uncachedTierFloor } from './test-support/uncached-tier-floor.ts';
import { okVitestBase } from './test-support/vitest.base.ts';
import scriptsConfig from './vitest.scripts.config.ts';

const okRulesFixtureLint = fileURLToPath(
  new URL('./test-support/ok-rules-fixture-lint.ts', import.meta.url),
);

type UncachedTierSource = {
  name: string;
  dir: string;
  config: ViteUserConfig;
  tierSetup?: readonly string[];
};

export const SOURCES: readonly UncachedTierSource[] = [
  { name: 'packages/app/vitest.config.ts', dir: 'packages/app', config: appConfig },
  { name: 'packages/cli/vitest.config.ts', dir: 'packages/cli', config: cliConfig },
  { name: 'packages/core/vitest.config.ts', dir: 'packages/core', config: coreConfig },
  { name: 'packages/desktop/vitest.config.ts', dir: 'packages/desktop', config: desktopConfig },
  { name: 'packages/server/vitest.config.ts', dir: 'packages/server', config: serverConfig },
  {
    name: 'vitest.scripts.config.ts',
    dir: '.',
    config: scriptsConfig,
    tierSetup: [okRulesFixtureLint],
  },
];

const reconcile = fileURLToPath(
  new URL('./test-support/uncached-tier-reconcile.ts', import.meta.url),
);

export function uncachedTierProjects(
  sources: readonly UncachedTierSource[],
): TestProjectInlineConfiguration[] {
  return sources.map(({ name, dir, config, tierSetup = [] }) => {
    const include = config.test?.include ?? [];
    const exclude = config.test?.exclude ?? [];
    const missing = UNCACHED_TEST_GLOBS.filter((glob) => !exclude.includes(glob));
    if (missing.length > 0) {
      throw new Error(
        `${UNCACHED_TIER_CONFIG}: ${name} does not exclude ${missing.join(', ')}, so its cached tier would run the suffixed files too and could replay a stale pass. Spread okVitestBase.test.exclude into its exclude.`,
      );
    }
    const suffixed = include.map((glob) => glob.replace(/\.test\.(?=[^/]*$)/, '.uncached.test.'));
    const unsuffixed = suffixed.filter((glob) => !glob.includes('.uncached.test.'));
    if (unsuffixed.length > 0) {
      throw new Error(
        `${UNCACHED_TIER_CONFIG}: ${name} includes ${unsuffixed.join(', ')}, which names no .test. segment, so the tier cannot derive the suffixed form of it. Name test files by their .test. segment in that include.`,
      );
    }
    const globalSetup = config.test?.globalSetup ?? [];
    return {
      ...config,
      extends: false,
      plugins: [...(config.plugins ?? []), uncachedTierFloor()],
      root: fileURLToPath(new URL(`./${dir}/`, import.meta.url)),
      test: {
        ...config.test,
        // UPSTREAM(vitest@5.1.0): a run refuses projects that share a sequence.groupOrder but carry different maxWorkers, so every tier project takes the base count whatever its source sets
        maxWorkers: okVitestBase.test.maxWorkers,
        projects: undefined,
        name,
        include: suffixed,
        exclude: exclude.filter((glob) => !UNCACHED_TEST_GLOBS.includes(glob)),
        globalSetup: [
          reconcile,
          ...tierSetup,
          ...(Array.isArray(globalSetup) ? globalSetup : [globalSetup]),
        ],
      },
    };
  });
}

export default defineConfig({
  test: {
    fsModuleCache: okVitestBase.test.fsModuleCache,
    projects: uncachedTierProjects(SOURCES),
  },
});
