import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../../test-support/vitest.base.ts';

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    include: ['src/**/*.network.test.ts'],
    fileParallelism: false,
  },
});
