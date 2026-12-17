import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

const HELPERS = 'packages/cli/src/commands/acp-harness-probe-*.test-helper.ts';

const CORE_DIR = 'packages/core';

const TSX_CONFIGS = ['packages/cli/tsconfig.json', 'tsconfig.json'] as const;

const CLI_MANIFEST = 'packages/cli/package.json';
const SERVER_MANIFEST = 'packages/server/package.json';

export const ROUND_READS = {
  test: './acp-harness-probe.test.ts',
  reads: `the plain Node processes that run each ${HELPERS} through tsx under the development condition, which read ${TSX_CONFIGS.join(' and ')} and ${CLI_MANIFEST} and reach ${CORE_DIR} by package name, which the read closure does not follow, so its sources and package.json are listed whole. Importing MCP removal also reads ${SERVER_MANIFEST} for the runtime version.`,
  roots: [HELPERS],
  include: [
    `${CORE_DIR}/src/**`,
    `${CORE_DIR}/package.json`,
    CLI_MANIFEST,
    SERVER_MANIFEST,
    ...TSX_CONFIGS,
  ],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${CORE_DIR}/**/*${suffix}`),
};
