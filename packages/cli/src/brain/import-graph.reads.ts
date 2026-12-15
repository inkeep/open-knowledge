import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

const PACKAGE_DIR = 'packages/cli';

const ROUTING_ENTRY = `${PACKAGE_DIR}/src/brain/routing.ts`;

const PACKAGES_REACHED_BY_NAME = [
  'packages/core',
  'packages/server',
  'packages/node-sqlite-host',
] as const;

const ROUTING_GRAPH_PACKAGES = [PACKAGE_DIR, ...PACKAGES_REACHED_BY_NAME] as const;

const TSX_CONFIGS = [`${PACKAGE_DIR}/tsconfig.json`, 'tsconfig.json'] as const;

export const ROUND_READS = {
  test: './import-graph.test.ts',
  reads: `the plain Node process that imports ${ROUTING_ENTRY} through tsx under the development condition, whose package modules lie under ${PACKAGE_DIR}/src, which reads ${TSX_CONFIGS.join(' and ')} and the package.json of each package it loads a module from; it reaches modules of ${PACKAGES_REACHED_BY_NAME.join(', ')} by package name, which the read closure does not follow, so those packages' sources are listed whole`,
  include: [
    ...ROUTING_GRAPH_PACKAGES.flatMap((dir) => [`${dir}/src/**`, `${dir}/package.json`]),
    ...TSX_CONFIGS,
  ],
  exclude: ROUTING_GRAPH_PACKAGES.flatMap((dir) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${dir}/**/*${suffix}`),
  ),
};
