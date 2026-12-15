import { WORKSPACE_ROLE_READING_MODULES } from '../scope.mjs';

export const ROUND_READS = {
  test: './no-workspace-role-parse.uncached.test.mjs',
  reads:
    'the rule, its fixture and README section, and the modules its scope leaves out, which it reads to check each still reads a workspace role',
  include: [
    'lint-plugins/ok-rules/**',
    'oxlint.config.ts',
    'test-support/test-only-source-file.mjs',
    ...WORKSPACE_ROLE_READING_MODULES,
  ],
};
