import { STORE_WRITE_CODE } from '../personal-settings-store-forms.mjs';

export const ROUND_READS = {
  test: './no-personal-settings-store-import.uncached.test.mjs',
  reads:
    'the rule, its names table, fixture and README section, and the lint configuration it copies into a scratch tree to lint planted files: every lint plugin, the oxlint, TypeScript and no-comments configs, the tag surface, the precedents the no-comments plugin validates and the test-only source marker; and the modules that define the settings and saved-theme store write code its names table guards, whose exports it checks',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
    ...STORE_WRITE_CODE.map(({ module }) => `${module}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`),
  ],
};
