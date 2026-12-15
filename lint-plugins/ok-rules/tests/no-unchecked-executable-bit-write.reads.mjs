const RULE = 'no-unchecked-executable-bit-write';

export const SANCTIONED_WRITERS = [
  'packages/server/src/folder-sync/admission.ts',
  'packages/sqlite-storage/src/registry/catalog/statements.ts',
  'packages/sqlite-storage/src/registry/uploads/upload-statements.ts',
  'packages/sqlite-storage/src/registry/catalog/plan.ts',
  'packages/sqlite-storage/src/registry/registry.ts',
  'packages/sqlite-storage/src/brain-import/assets.ts',
  'packages/server/src/brain-pages/create.ts',
];

export const ROUND_READS = {
  test: `./${RULE}.uncached.test.mjs`,
  reads:
    'the sanctioned writer files whose directives it counts and replays, among every package TypeScript file in the rule scope, which it reads for its directive census, and the rule, its fixture and README section, the oxlint config that loads it, the lint-plugins modules, no-comments configuration and precedent registry that config loads, the test-only source marker they read and the config reader it calls',
  include: [
    ...SANCTIONED_WRITERS,
    'packages/**/*.{ts,tsx,mts,cts}',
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
  ],
  exclude: [
    'packages/**/*.test.{ts,tsx,mts}',
    'packages/**/*.test-helper.ts',
    'packages/**/*.e2e.ts',
  ],
};
