import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

export default defineConfig(
  withSharedWorkers(okVitestBase, {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: [],
  }),
);
