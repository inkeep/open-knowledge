import { existsSync, readdirSync } from 'node:fs';
import type { KnipConfig } from 'knip';

const fidelityOnlyAppDeps = existsSync('packages/app/tests/fidelity')
  ? []
  : ['fast-check', 'commonmark.json', 'remark-mdx', 'remark-parse'];

const PREDICATE_DIR = 'lint-plugins/no-comments';

const differentialOnlyRootDeps =
  existsSync(PREDICATE_DIR) &&
  readdirSync(PREDICATE_DIR).some((entry) => entry.includes('.private.'))
    ? []
    : ['yaml'];

const CORE_BRIDGE_DIR = 'packages/core/src/bridge';

const differentialOnlyCoreDeps = readdirSync(CORE_BRIDGE_DIR).some((entry) =>
  entry.includes('.private.'),
)
  ? []
  : ['node-diff3'];

const sqliteShellsUnreached = !readdirSync('packages/node-sqlite-host/src').some((entry) =>
  entry.includes('.private.'),
);

const sqliteShellOnly = <T>(values: T[]): T[] => (sqliteShellsUnreached ? values : []);

const BACKGROUND_HOST_WIRING_DIR = 'packages/cli/src/background-host/host';

const backgroundHostWiringUnreached = !(
  existsSync(BACKGROUND_HOST_WIRING_DIR) &&
  readdirSync(BACKGROUND_HOST_WIRING_DIR).some((entry) => entry.includes('.private.'))
);

const unreachedBackgroundHostModules: Record<string, 'files'[]> = backgroundHostWiringUnreached
  ? { 'packages/cli/src/background-host/children/brain-server-operation.ts': ['files'] }
  : {};

export default {
  tags: ['-lintignore'],
  ignoreExportsUsedInFile: true,
  ignore: ['plugins/*/skills/*/scripts/**'],
  ignoreDependencies: [
    ...differentialOnlyRootDeps,
    'lint-staged', // not sure if it's false positive
    'husky',
    'micromark',
    'tm-grammars',
    'tm-grammars-1.32.22',
    '@typescript/native',
    'zod',
  ],
  ignoreBinaries: [
    'uv',
    'mkfifo', // named-pipe creation — keepalive-orphan-reaping.test.ts
    'swift',
    'xdg-mime', // Linux default-app query — desktop ipc-handlers.ts
    'ssh-keygen',
    'mkcert',
    'rustup',
    'magick',
    'pwsh',
  ],
  ignoreIssues: {
    ...unreachedBackgroundHostModules,
    'test-support/vitest.base.ts': ['exports'],
    'packages/app/src/locales/**': ['files'],
    'packages/app/src/components/ui/*': ['exports'],
    'docs/src/components/ui/*': ['exports'],
    'docs/source.config.ts': ['exports'],
    'packages/app/src/editor/extensions/internal-link.ts': ['exports', 'types'],
    'packages/app/src/editor/clipboard/serialize.ts': ['types'],
    '{reports,specs}/**': ['files', 'exports', 'types'],
    'tests/integration/**': ['files'],
    'packages/core/src/desktop-bridge.ts': ['files', 'types'],
    'packages/desktop/src/shared/ipc-events.ts': ['files'],
    'docs/content/**/*.mdx': ['files'],
    'docs/_snippets/**/*.mdx': ['files'],
    'packages/app/src/components/McpConsentDialogBody.tsx': ['duplicates'],
    'packages/core/src/extensions/list.ts': ['duplicates'],
    'packages/desktop/src/main/auto-updater.ts': ['types'],
    'packages/app/src/lib/perf/index.ts': ['exports', 'types'],
    'packages/app/src/lib/perf/env-override.ts': ['types'],
    'packages/app/src/lib/perf/mark.ts': ['types'],
    'packages/app/src/editor/typing-burst-detector.ts': ['exports', 'types'],
    'packages/server/src/bridge-intake.ts': ['types'],
    '**/*.type-tests.ts': ['files'],
    'packages/server/src/http/error-response.ts': ['exports'],
    '.{agents,codex}/skills/**': ['files'],
    'lint-plugins/no-comments/__fixtures__/**': ['files'],
    'lint-plugins/ok-rules/__fixtures__/**': ['files', 'exports'],
    '**/*.reads.{ts,mjs}': ['files', 'exports'],
    '**/*.read-scope.{ts,mjs}': ['files', 'exports'],
    'scripts/compute-next-beta.mjs': ['files'],
    'scripts/build-slack-release-payload.mjs': ['files'],
    'scripts/assert-smoke-not-vacuous.mjs': ['files'],
    'packages/native-config/scripts/ci-toolchain.mjs': ['files'],
    'scripts/assert-app-built.mjs': ['files'],
    'scripts/acp-mcp-rig/*.mjs': ['files'],
    'scripts/brain-naming-lease.*.mjs': ['files'],
    'packages/desktop/src/main/url-scheme.ts': ['types'],
    'packages/desktop/src/shared/bridge-contract.ts': ['types'],
    'packages/desktop/src/shared/ipc-channels.ts': ['types'],
    'packages/app/src/lib/desktop-bridge-types.ts': ['types'],
    'packages/server/src/git-preflight.ts': ['exports'],
    'packages/cli/src/commands/diagnose-health.ts': ['exports'],
    'packages/cli/src/commands/diagnose-health-checks/git.ts': ['exports'],
    'packages/cli/src/commands/diagnose-health-checks/index.ts': ['exports', 'types'],
    'packages/cli/src/commands/diagnose-health-checks/types.ts': ['types'],
    'packages/native-config/index.js': ['unlisted', 'unresolved'],
  },
  workspaces: {
    '.': {
      entry: [
        'test-support/fixtures/no-net-connect/no-net-connect.fixture.ts',
        'test-support/fixtures/read-declarations/vitest.read-declarations-fixture.config.ts',
        'test-support/fixtures/read-declarations/*.cjs',
        'test-support/read-declarations-observer-preload.mjs',
        'test-support/fixtures/no-net-connect/shared-worker-*.fixture.ts',
        'test-support/fixtures/shared-worker-timers/*.fixture.ts',
        'test-support/fixtures/shared-worker-timers/package.setup.ts',
        'test-support/fixtures/shared-worker-timers/vitest.config.ts',
        'scripts/assert-stderr-artifact-present.mjs',
        'scripts/verify-native-windows-tools.mjs',
        'scripts/check-browser-storage-exemptions.mjs',
        'scripts/check-no-major-changeset.mjs',
        '.github/scripts/capture-release-bundle.mjs',
      ],
      vitest: { entry: ['**/*.uncached.test.{ts,tsx,mjs}', '!.{agents,codex}/skills/**'] },
    },
    'packages/app': {
      entry: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*-page.test-helper.{ts,tsx}',
        'tests/**/*.{test,e2e}.ts',
        'tests/**/*.test-helper.{ts,tsx}',
        'tests/perf/lib/*.ts',
        'tests/dom/**/*.ts',
        'vite.prebuilt-dev.ts',
        'vite.renderer-transforms.ts',
        'tests/stress/_helpers/reuse/server-supervisor.ts',
        'tests/foundation/fixtures/dependency-reload/unlisted-dependency.js',
        'src/routes/**/*.tsx',
        'src/lib/shiki-bundle-shim.ts',
        'src/lib/shiki-wasm-shim.ts',
        'src/lib/pierre-theming-themes-shim.ts',
      ],
      project: ['src/**', 'tests/foundation/browser-lazy-preload.ts'],
      ignoreDependencies: fidelityOnlyAppDeps,
    },
    'packages/core': {
      entry: [
        'src/**/*.test.ts',
        'tests/**/*.ts',
        'src/markdown/fixtures/perf/generate.ts',
        'scripts/*.ts',
        'src/**/*.typelock.ts',
      ],
      project: 'src/**',
      ignoreDependencies: [...differentialOnlyCoreDeps],
    },
    docs: {
      entry: ['src/**/*.test.{ts,tsx}'],
      next: { config: [] },
    },
    'packages/server': {
      entry: [
        'src/**/*.test.ts',
        'src/brain-http.type-tests.ts',
        'src/bash/read-scoped-overlay-fs.type-tests.ts',
      ],
      project: 'src/**',
      ignoreDependencies: [
        '@types/shell-quote',
      ],
    },
    'packages/daemon': {
      entry: ['src/**/*.test.ts', 'src/crash-daemon-entry.ts'],
      project: 'src/**',
    },
    'packages/slidev-toolchain': {
      entry: ['payload.mjs', 'runner/native-preview.mjs'],
      ignoreDependencies: ['@slidev/theme-default', 'floating-vue'],
    },
    'packages/cli': {
      tsdown: { config: ['tsdown*.{ts,mts,cts,js,mjs,cjs,json}', 'package.json'] },
      entry: [
        'src/**/*.test.ts',
        'scripts/*.ts',
        'scripts/*.private.mjs',
        'tests/**/*.ts',
        'tests/**/*.mjs',
        'src/mcp/brain/offline-cloud-bridge.test-helper.ts',
        'src/brain-checks/held-locator.test-helper.ts',
        'src/brain/brain-server.test-helper.ts',
        'src/brain/files-read-driver.test-helper.ts',
        'src/commands/acp-harness-probe-no-descriptors.test-helper.ts',
        'src/commands/acp-harness-probe-host-exit.test-helper.ts',
      ],
      ignoreDependencies: ['better-sqlite3'],
    },
    'packages/desktop': {
      entry: [
        'electron.vite.config.ts',
        'src/main/entry.ts',
        'src/utility/server-entry.ts',
        'src/utility/pty-host-entry.ts',
        'src/utility/agent-host/entry.ts',
        'src/utility/convert-host.ts',
        'src/utility/detached-launch-entry.ts',
        'src/**/*.test.ts',
        'scripts/*.mjs',
        'tests/**/*.test.ts',
        'tests/**/*.test.mjs',
        'tests/support/fixtures/final-failure-annotations/*.ts',
        'tests/support/final-failure-annotations.type-tests.ts',
      ],
      ignoreDependencies: [
        'culori',
        'yjs',
        '@lingui/vite-plugin',
        '@vitejs/plugin-react',
        'oxc-transform-react',
        '@inkeep/openknowledge-native-config',
      ],
      project: 'src/**',
      'electron-vite': { config: [] },
    },
    'packages/node-sqlite-host': {
      ignoreDependencies: sqliteShellOnly([
        '@modelcontextprotocol/inspector',
        '@opentelemetry/api',
        '@opentelemetry/context-async-hooks',
        '@opentelemetry/core',
        '@opentelemetry/sdk-trace-base',
      ]),
    },
    'packages/sqlite-storage': {
      drizzle: {
        config: [
          'drizzle.config.ts',
          'drizzle.custody.config.ts',
          'drizzle.index-read.config.ts',
          'drizzle.index-search.config.ts',
          'drizzle.local-search.config.ts',
        ],
      },
    },
  },
} satisfies KnipConfig;
