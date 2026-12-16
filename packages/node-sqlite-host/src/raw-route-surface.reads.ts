import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const REGISTRATION_ROOTS = [
  'packages/node-sqlite-host/src',
  'packages/server/src',
  'packages/core/src',
];
export const SOURCE_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts'];
export const SKIPPED_DIRECTORIES = ['node_modules', 'dist', 'tests'];

export const ROUND_READS = {
  test: './raw-route-surface.test.ts',
  reads:
    'every non-test source file under the three roots it scans for quoted root paths to probe on the folder host; the protocol and test-hook route set; the server package manifest the booted host reads its version from; and the test-only predicate it filters by',
  include: [
    ...REGISTRATION_ROOTS.map((root) => `${root}/**/*.{${SOURCE_EXTENSIONS.join(',')}}`),
    'packages/server/package.json',
    'test-support/test-only-source-file.mjs',
  ],
  exclude: REGISTRATION_ROOTS.flatMap((root) => [
    `${root}/**/*.d.ts`,
    ...SKIPPED_DIRECTORIES.map((directory) => `${root}/**/${directory}/**`),
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ]),
};
