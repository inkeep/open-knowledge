import { globSync } from 'node:fs';
import { dirname } from 'node:path';

const RULE = 'no-document-name-guess';

export const PACKAGE_DIRS = globSync('*/package.json', {
  cwd: new URL('../../../packages/', import.meta.url),
})
  .map(dirname)
  .sort();

const OUTSIDE_APP = `packages/{${PACKAGE_DIRS.filter((name) => name !== 'app').join(',')}}`;

export const EXEMPT_SITES = {
  'packages/app/src/lib/create-page.ts': 1,
  'packages/app/src/lib/download-markdown.ts': 1,
  'packages/cli/src/commands/migrate/notion/base64-images.ts': 1,
  'packages/core/src/document-path.ts': 1,
  'packages/core/src/search/search-snippet.ts': 1,
  'packages/server/src/link-resolution.ts': 1,
  'packages/sqlite-storage/src/search-query.ts': 2,
};

export const ROUND_READS = {
  test: `./${RULE}.uncached.test.mjs`,
  reads:
    'every package source file in the rule scope, which it reads for its directive census, among them the exempt sites it counts, and the rule, its fixture and README section, the oxlint config that loads it, the lint-plugins modules, no-comments configuration and precedent registry that config loads, the test-only source marker they read, the config reader it calls, and the package manifests, TypeScript configs, shadcn registry and stylesheets the shadcn plugin reads when it lints an app file, which takes in the UI kit folder and its tests',
  include: [
    ...Object.keys(EXEMPT_SITES),
    'packages/**/*.{ts,tsx,mts,cts,mjs}',
    'lint-plugins/no-comments/**',
    'PRECEDENTS.md',
    'lint-plugins/ok-rules/**',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'test-support/test-only-source-file.mjs',
    `lint-plugins/ok-rules/rules/${RULE}.mjs`,
    `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`,
    'lint-plugins/ok-rules/README.md',
    'oxlint.config.ts',
    'test-support/read-ok-rules-config.test-helper.ts',
    'tsconfig.json',
    'packages/*/package.json',
    'packages/*/tsconfig.json',
    'packages/app/components.json',
    'packages/app/src/*.css',
    'packages/app/src/components/*.css',
    'packages/core/src/styles/*.css',
  ],
  exclude: [
    `${OUTSIDE_APP}/**/*.test.{ts,tsx,mts,cts,mjs}`,
    `${OUTSIDE_APP}/**/*.test-helper.{ts,tsx,mts,cts,mjs}`,
    `${OUTSIDE_APP}/**/*.e2e.ts`,
  ],
};
