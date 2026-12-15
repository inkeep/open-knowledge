import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../../test-support/vitest.base.ts';
import { isolatedHomeEnvironment } from './vitest.config.ts';

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    include: ['tests/released-cli/**/*.released.ts'],
    setupFiles: [
      ...okVitestBase.test.setupFiles,
      isolatedHomeEnvironment,
      fileURLToPath(
        new URL('../../test-support/server-authority-registry.setup.ts', import.meta.url),
      ),
    ],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 600_000,
  },
});
