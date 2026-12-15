import { STARTUP_READER } from '../personal-settings-reader-forms.mjs';

export const ROUND_READS = {
  test: './no-personal-settings-startup-reader-import.uncached.test.mjs',
  reads:
    'the reader rule, names table and exact importer list, its fixture and README, its production lint inputs and test-only source marker, and the module whose reader export it guards',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
    `${STARTUP_READER.module}.ts`,
  ],
};
