import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

const HANG_GUARD_MS = 120_000;

const serverAuthorityRegistrySetup = fileURLToPath(
  new URL('../../test-support/server-authority-registry.setup.ts', import.meta.url),
);

export const NODE_SQLITE_HOST_ISOLATED_TEST_FILES: readonly string[] = [
  'src/local-folder-telemetry.test.ts',
];

const MEASURED_CI_RUNNER_CPUS = 4;

const ciLinuxWorkersFor = (
  platform: string,
  ci: string | undefined,
  cpus: number,
): { maxWorkers?: number } =>
  ci && platform === 'linux' && cpus === MEASURED_CI_RUNNER_CPUS
    ? { maxWorkers: MEASURED_CI_RUNNER_CPUS }
    : {};

const nodeSqliteHost = withSharedWorkers(
  {
    ...okVitestBase,
    test: {
      ...okVitestBase.test,
      setupFiles: [...okVitestBase.test.setupFiles, serverAuthorityRegistrySetup],
      testTimeout: HANG_GUARD_MS,
      hookTimeout: HANG_GUARD_MS,
    },
  },
  {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: NODE_SQLITE_HOST_ISOLATED_TEST_FILES,
  },
);

const projectWorkers = ciLinuxWorkersFor(process.platform, process.env.CI, availableParallelism());

export default defineConfig({
  ...nodeSqliteHost,
  test: {
    ...nodeSqliteHost.test,
    projects: nodeSqliteHost.test.projects.map((project) => ({
      ...project,
      test: { ...project.test, ...projectWorkers },
    })),
  },
});
