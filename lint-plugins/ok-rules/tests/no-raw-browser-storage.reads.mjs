import { RAW_BROWSER_STORAGE } from '../browser-storage-forms.mjs';

export const ROUND_READS = {
  test: './no-raw-browser-storage.uncached.test.mjs',
  reads:
    'the rule, its forms table, exempt list, fixture and README section, and the lint configuration it copies into a scratch tree to lint planted files: every lint plugin, the oxlint, TypeScript and no-comments configs, the tag surface, the precedents the no-comments plugin validates and the test-only source marker; and the app modules of the name-taking wrappers its forms table names, whose exports it checks',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
    ...RAW_BROWSER_STORAGE.entryPoints.map(
      ({ module }) => `${module}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`,
    ),
  ],
};
