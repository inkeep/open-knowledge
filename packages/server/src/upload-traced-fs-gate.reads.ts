import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

const SERVER_SOURCE = 'packages/server/src';

export const ROUND_READS = {
  test: './upload-traced-fs-gate.test.ts',
  reads:
    'every server source .ts file that is neither test-only nor a declaration file, which covers the upload write paths it parses and the modules they import; the package manifest its parser reads to resolve imports; and the test-only predicate it filters by',
  include: [
    `${SERVER_SOURCE}/**/*.ts`,
    'packages/server/package.json',
    'test-support/test-only-source-file.mjs',
  ],
  exclude: [
    `${SERVER_SOURCE}/**/*.d.ts`,
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${SERVER_SOURCE}/**/*${suffix}`),
  ],
};
