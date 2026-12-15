import { RUNTIME_PROFILE_CAPABILITY_ALLOWLIST } from '../runtime-profile-capability-allowlist.mjs';

export const ROUND_READS = {
  test: './no-runtime-profile-capability-proxy.uncached.test.mjs',
  reads:
    'the profile readers and comparisons in every file the capability allowlist exempts, and the allowlist that names them, then the lint configuration it copies into a scratch tree to lint planted files: every lint plugin, the oxlint, TypeScript and no-comments configs, the tag surface, the precedents the no-comments plugin validates and the test-only source marker',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
    ...Object.keys(RUNTIME_PROFILE_CAPABILITY_ALLOWLIST),
  ],
};
