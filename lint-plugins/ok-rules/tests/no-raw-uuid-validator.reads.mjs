const RULE = 'no-raw-uuid-validator';

export const EXEMPT_SITES = {
  'packages/app/src/build/test-server-startup-plugin.ts': 1,
  'packages/core/src/acp/thread-protocol.ts': 1,
  'packages/core/src/cloud-auth/native-account-auth.ts': 1,
  'packages/core/src/principal-id.ts': 1,
  'packages/core/src/schemas/api/_shared.ts': 1,
  'packages/core/src/slides-preview.ts': 1,
  'packages/daemon/src/folder-sync-binding.ts': 1,
  'packages/daemon/src/publication.ts': 1,
  'packages/desktop/src/main/chat-attachments.ts': 1,
  'packages/desktop/src/shared/agent-host.ts': 1,
  'packages/local-brain/src/locator-read.ts': 1,
  'packages/server/src/acp/thread-persistence.ts': 1,
  'packages/server/src/resident-holder-diagnostics.ts': 1,
  'packages/server/src/server-authority-lease.ts': 2,
  'packages/server/src/server-authority.ts': 1,
  'packages/server/src/sync-handshake-span-extension.ts': 1,
};

export const ROUND_READS = {
  test: `./${RULE}.uncached.test.mjs`,
  reads:
    'every package source file in the rule scope, which it reads for its directive census, among them the exempt sites it counts, and the rule, its fixture and README section, the oxlint config that loads it, the lint-plugins modules, no-comments configuration and precedent registry that config loads, the test-only source marker they read, the config reader it calls, and the package manifests, TypeScript configs, shadcn registry and stylesheets the shadcn plugin reads when it lints an app file',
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
    'packages/**/*.test.{ts,tsx,mts,cts,mjs}',
    'packages/**/*.test-helper.{ts,tsx,mts,cts,mjs}',
    'packages/**/*.e2e.ts',
  ],
};
