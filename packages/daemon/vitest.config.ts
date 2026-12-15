import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { durationSequence } from '../../test-support/duration-sequencer.ts';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

// WARN: package.json's test:shard1 to test:shard6 scripts override this cap with --maxWorkers=3, and the CI test-selection planner passes each script's count to its cell's selected-files run, so CI's daemon cells use three forks whole or narrowed; this cap of two governs unsharded runs and narrowed-file runs outside those cells.
// Spread rather than inlined for the same reason the base does it: the
// flattened Vitest 4 pool knobs are not on the exported `InlineConfig` type.
const workerCap = { minWorkers: 1, maxWorkers: 2 };

const appSrcDir = fileURLToPath(new URL('../app/src/', import.meta.url));
const linguiMacroShim = fileURLToPath(
  new URL('../app/tests/lingui-macro-shim.tsx', import.meta.url),
);

export const DAEMON_ISOLATED_TEST_FILES: readonly string[] = ['vitest.config.test.ts'];

const shared = withSharedWorkers(
  {
    ...okVitestBase,
    resolve: {
      ...okVitestBase.resolve,
      alias: [
        { find: '@lingui/react/macro', replacement: linguiMacroShim },
        { find: '@lingui/core/macro', replacement: linguiMacroShim },
        { find: /^@\//, replacement: appSrcDir },
      ],
    },
    test: { ...okVitestBase.test, ...workerCap },
  },
  {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: DAEMON_ISOLATED_TEST_FILES,
  },
);

export default defineConfig({
  ...shared,
  test: { ...shared.test, sequence: durationSequence(new URL('./', import.meta.url)) },
});
