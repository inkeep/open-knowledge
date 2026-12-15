import { defineConfig } from 'vitest/config';
import { UNCACHED_TEST_GLOBS } from '../../uncached-tier.ts';
import { okVitestBase } from '../../vitest.base.ts';

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    globals: true,
    include: ['*.guard.test.mjs', '*.uncached.test.mjs'],
    exclude: okVitestBase.test.exclude.filter((glob) => !UNCACHED_TEST_GLOBS.includes(glob)),
    maxWorkers: 1,
  },
});
