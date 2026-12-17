import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

const runtimeLoggerResetPath = fileURLToPath(
  new URL('./src/runtime-logger-reset.test-helper.ts', import.meta.url),
);

const serverAuthorityRegistrySetup = fileURLToPath(
  new URL('../../test-support/server-authority-registry.setup.ts', import.meta.url),
);
const undeclaredAnswersSetup = fileURLToPath(
  new URL('./src/public-api/undeclared-answers.test-helper.ts', import.meta.url),
);
const zodCompileSetup = fileURLToPath(
  new URL('./tests/support/zod-compile.test-helper.ts', import.meta.url),
);

const testAuthorityRegistryDefault = fileURLToPath(
  new URL('./src/test-authority-registry.test-helper.ts', import.meta.url),
);

export const SERVER_ISOLATED_TEST_FILES: readonly string[] = [
  'src/config-file-watcher-readiness.test.ts',
  'src/content-divergence-telemetry.test.ts',
  'src/content-filter.test.ts',
  'src/logger.test.ts',
  'src/orphan-hints-telemetry.test.ts',
  'src/polled-path-watcher.test.ts',
  'src/polled-watcher-contract.test.ts',
  'src/runtime-logger.test.ts',
];

export const SERVER_INTEGRATION_TEST_FILES: readonly string[] = [
  'src/acp/agent-direct-start.integration.test.ts',
  'src/acp/agent-start.test.ts',
  'src/acp/agent-update-launch.integration.test.ts',
  'src/acp/claude-runtime-retry.windows.test.ts',
  'src/acp/fs-read-seam.integration.test.ts',
  'src/acp/launch-package-acquisition.test.ts',
  'src/acp/launch-preparation.test.ts',
  'src/acp/managed-runtime-flow.integration.test.ts',
  'src/acp/pi-bridge-flow.integration.test.ts',
  'src/acp/project-trust-flow.integration.test.ts',
  'src/acp/thread-manager.integration.test.ts',
  'src/acp/unclaimed-agent.integration.test.ts',
  'src/asset-serve-middleware.integration.test.ts',
  'src/bridge-loss-detector.test.ts',
  'src/config-file-watcher-readiness.test.ts',
  'src/content-filter.test.ts',
  'src/polled-path-watcher.test.ts',
  'src/polled-watcher-contract.test.ts',
  'src/server-observers.producer-guard.test.ts',
  'src/sync-step1-guard.integration.test.ts',
];

export default defineConfig(
  withSharedWorkers(
    {
      ...okVitestBase,
      test: {
        ...okVitestBase.test,
        setupFiles: [
          serverAuthorityRegistrySetup,
          ...okVitestBase.test.setupFiles,
          runtimeLoggerResetPath,
          zodCompileSetup,
          testAuthorityRegistryDefault,
          undeclaredAnswersSetup,
        ],
        exclude: [...okVitestBase.test.exclude, '**/*.network.test.ts', '.ok-skill-publish-*'],
      },
    },
    {
      root: new URL('./', import.meta.url),
      pool: 'forks',
      isolated: SERVER_ISOLATED_TEST_FILES,
      integration: SERVER_INTEGRATION_TEST_FILES,
    },
  ),
);
