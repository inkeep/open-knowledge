import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { okVitestBase, withSharedWorkers } from '../../vitest.base.ts';

class InFileOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    return files.toSorted((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

const root = new URL('./', import.meta.url);
const project = withSharedWorkers(
  {
    ...okVitestBase,
    root: fileURLToPath(root),
    cacheDir: join(tmpdir(), 'vite'),
    test: {
      fsModuleCachePath: join(tmpdir(), 'vitest-modules'),
      include: ['*.fixture.ts'],
      exclude: okVitestBase.test.exclude,
      globalSetup: okVitestBase.test.globalSetup,
      setupFiles: [
        ...okVitestBase.test.setupFiles,
        fileURLToPath(
          new URL('../../../packages/app/tests/foundation/animation-frame.setup.ts', root),
        ),
        fileURLToPath(new URL('./package.setup.ts', root)),
      ],
      maxWorkers: 1,
    },
  },
  { root, pool: 'forks', isolated: [] },
);

export default defineConfig({
  ...project,
  test: {
    ...project.test,
    sequence: { sequencer: InFileOrder },
    reporters: [
      'json',
      {
        onTestRunEnd(_modules, errors) {
          writeFileSync(
            join(tmpdir(), 'unhandled-errors.json'),
            JSON.stringify(
              errors.map(({ name, message, stack, type, VITEST_TEST_PATH, VITEST_TEST_NAME }) => ({
                name,
                message,
                stack,
                type,
                VITEST_TEST_PATH,
                VITEST_TEST_NAME,
              })),
            ),
          );
        },
      },
    ],
  },
});
