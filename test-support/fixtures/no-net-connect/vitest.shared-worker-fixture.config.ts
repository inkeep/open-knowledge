import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../../vitest.base.ts';

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    include: ['test-support/fixtures/no-net-connect/shared-worker-*.fixture.ts'],
    isolate: false,
    maxWorkers: 1,
  },
});
