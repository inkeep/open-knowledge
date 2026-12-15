import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { durationSequence } from '../../test-support/duration-sequencer.ts';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

const serverAuthorityRegistrySetup = fileURLToPath(
  new URL('../../test-support/server-authority-registry.setup.ts', import.meta.url),
);
export const isolatedHomeEnvironment = fileURLToPath(
  new URL('./tests/support/isolated-home-env.test-helper.ts', import.meta.url),
);
const appSrcDir = fileURLToPath(new URL('../app/src/', import.meta.url));

/**
 * Vitest config for packages/cli (unit + integration tier).
 *
 * Spreads the shared workspace base (`development` export-condition pin,
 * `bun:test` alias shim, `Bun` global facade, `import.meta.dir` transform, 30s
 * timeout). The base `include` matches every `*.test.ts` under the package. The
 * black-box `tests/e2e/cli-linux-e2e.ts` deliberately omits the `.test` infix so
 * it stays out of this tier; it runs under `vitest.e2e.config.ts`.
 */
export const CLI_ISOLATED_TEST_FILES: readonly string[] = [
  'src/cli-logger.test.ts',
  'src/integrations/registry-apply.test.ts',
  'src/mcp/brain/stdio-http-bridge.test.ts',
  'vitest.config.test.ts',
];

const shared = withSharedWorkers(
  {
    ...okVitestBase,
    resolve: {
      ...okVitestBase.resolve,
      alias: [{ find: /^@\//, replacement: appSrcDir }],
    },
    test: {
      ...okVitestBase.test,
      setupFiles: [
        ...okVitestBase.test.setupFiles,
        fileURLToPath(new URL('./tests/support/zod-compile.test-helper.ts', import.meta.url)),
        isolatedHomeEnvironment,
        serverAuthorityRegistrySetup,
        fileURLToPath(
          new URL('../../test-support/windows-process-start-reader.setup.ts', import.meta.url),
        ),
      ],
      exclude: [...okVitestBase.test.exclude, '.ok-skill-publish-*'],
    },
  },
  {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: CLI_ISOLATED_TEST_FILES,
  },
);

export default defineConfig({
  ...shared,
  test: { ...shared.test, sequence: durationSequence(new URL('./', import.meta.url)) },
});
