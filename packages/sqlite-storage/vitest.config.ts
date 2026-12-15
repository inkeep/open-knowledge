import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

export default defineConfig(
  withSharedWorkers(
    {
      ...okVitestBase,
      test: {
        ...okVitestBase.test,
        testTimeout: 120_000,
        hookTimeout: 120_000,
      },
    },
    {
      root: new URL('./', import.meta.url),
      pool: 'forks',
      isolated: [],
    },
  ),
);
