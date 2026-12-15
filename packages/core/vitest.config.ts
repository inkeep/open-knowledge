import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

export const CORE_ISOLATED_TEST_FILES: readonly string[] = [];

/**
 * Vitest config for packages/core.
 *
 * Spreads the shared workspace base (`development` export-condition pin,
 * `bun:test` alias shim, `Bun` global facade, `import.meta.dir` transform, 30s
 * timeout). The base `include` matches every `*.test.ts` under the package; each
 * `test*` npm script narrows to its tier with path positionals.
 */
export default defineConfig(
  withSharedWorkers(okVitestBase, {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: CORE_ISOLATED_TEST_FILES,
  }),
);
