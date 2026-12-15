import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

/**
 * Vitest config for packages/desktop.
 *
 * Spreads the shared workspace base (`development` export-condition pin,
 * `bun:test` alias shim, `Bun` global facade, `import.meta.dir` transform, 30s
 * timeout, node environment). Desktop tests exercise the Electron main /
 * utility processes and never touch a DOM, so the base `node` environment is
 * correct — no jsdom project.
 *
 * The include adds `**\/*.test.mjs`: the base glob is `**\/*.test.ts?(x)`, so
 * on its own it would miss any suite written as `.mjs` — e.g. the guards that
 * import a plain `.mjs` driver directly rather than through TypeScript.
 * Keep the glob broad: narrowing it to match today's filenames would
 * un-discover the next one silently, with vitest reporting fewer tests and no
 * error.
 */

const lumeQaExcludeFor = (platform: string, optIn: string | undefined): string[] =>
  platform === 'darwin' && optIn === '1' ? [] : ['tests/lume-qa/**'];

const ciLinuxWorkersFor = (
  platform: string,
  ci: string | undefined,
  cpus: number,
): { maxWorkers?: number } => (ci && platform === 'linux' && cpus >= 4 ? { maxWorkers: cpus } : {});

const DESKTOP_ISOLATED_TEST_FILES: readonly string[] = [
  'src/main/desktop-logger.test.ts',
  'src/main/path-install-dev.test.ts',
  'tests/unit/uninstall-module-graph.test.ts',
];

const desktop = withSharedWorkers(
  {
    ...okVitestBase,
    test: {
      ...okVitestBase.test,
      setupFiles: [
        ...okVitestBase.test.setupFiles,
        fileURLToPath(
          new URL('../../test-support/windows-process-start-reader.setup.ts', import.meta.url),
        ),
      ],
      include: ['**/*.test.ts?(x)', '**/*.test.mjs'],
      exclude: [
        ...okVitestBase.test.exclude,
        ...lumeQaExcludeFor(process.platform, process.env.OK_LUME_QA_SUITES),
        'tests/native/*.native.test.mjs',
        '**/*.network.test.ts',
        'out/**',
        'dist-desktop/**',
        '.variant-build/**',
        'build/parcel-watcher-staging/**',
      ],
      globalSetup: [
        ...okVitestBase.test.globalSetup,
        fileURLToPath(new URL('../app/scripts/compile-i18n-catalogs.ts', import.meta.url)),
      ],
    },
  },
  {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: DESKTOP_ISOLATED_TEST_FILES,
  },
);

const projectWorkers = ciLinuxWorkersFor(process.platform, process.env.CI, availableParallelism());

export default defineConfig({
  ...desktop,
  test: {
    ...desktop.test,
    projects: desktop.test.projects.map((project) => ({
      ...project,
      test: { ...project.test, ...projectWorkers },
    })),
  },
});
