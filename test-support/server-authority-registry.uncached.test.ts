import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, onTestFailed, test } from 'vitest';
import { mergeConfig, type ViteUserConfig } from 'vitest/config';
import { createVitest, type Reporter, type TestModule } from 'vitest/node';
import type {} from './fixtures/server-authority-observation.test-helper.ts';
import { withTempDir } from './temp-dir.test-helper.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const ownerPreload = new URL('./fixtures/server-authority-owner.test-helper.mjs', import.meta.url)
  .href;
const observationSetup = fileURLToPath(
  new URL('./fixtures/server-authority-observation.test-helper.ts', import.meta.url),
);
const testOwnedModules = /\.test(?:-helper)?\.[cm]?[jt]sx?$/;
const serverAndCoreSource = /\/packages\/(?:core|server)\/src\//;
const observationOverrides: ViteUserConfig = {
  test: {
    setupFiles: [observationSetup],
    server: { deps: { inline: [testOwnedModules], external: [serverAndCoreSource] } },
  },
};
const scriptsConfig = 'vitest.scripts.config.ts';
const serverConfig = 'packages/server/vitest.config.ts';
const helperFixture = relative(
  root,
  fileURLToPath(new URL('./fixtures/server-authority-registry.fixture.ts', import.meta.url)),
)
  .split(sep)
  .join('/');

type DeclaredProject = ViteUserConfig & {
  extends?: unknown;
  test: NonNullable<ViteUserConfig['test']> & { name?: string; include?: string[] };
};

async function owningProject(configPath: string, file: string): Promise<DeclaredProject | null> {
  const loaded: { default: ViteUserConfig } = await import(pathToFileURL(configPath).href);
  const projects = loaded.default.test?.projects;
  if (!Array.isArray(projects)) return null;
  const declared = projects as DeclaredProject[];
  const relativeFile = relative(dirname(configPath), join(root, file)).split(sep).join('/');
  const owner =
    declared.find((project) => project.test.include?.includes(relativeFile)) ??
    declared.find((project) => project.test.name === 'shared');
  if (owner === undefined) throw new Error(`${configPath} declares no project that runs ${file}`);
  return owner;
}

async function createRegistryRunner(
  temp: string,
  file: string,
  testNamePattern: string,
  config: string,
  reporter: Reporter,
) {
  const configPath = join(root, config);
  const projectRoot = dirname(configPath);
  const project = await owningProject(configPath, file);
  const { extends: _extends, ...projectConfig } = project ?? {};
  return createVitest(
    {
      root: projectRoot,
      config: project === null ? configPath : false,
      watch: false,
      include: [relative(projectRoot, join(root, file)).split(sep).join('/')],
      testNamePattern,
      maxWorkers: 1,
      pool: 'forks',
      fsModuleCache: true,
      execArgv: ['--import', ownerPreload],
      env: { TMPDIR: temp, TMP: temp, TEMP: temp },
      reporters: [reporter],
    },
    project === null ? observationOverrides : mergeConfig(projectConfig, observationOverrides),
  );
}

async function runConsumer(
  temp: string,
  file: string,
  name: string,
  config: string,
): Promise<Set<string>> {
  const allocated = new Set<string>();
  let testModules: TestModule[] = [];
  const started = performance.now();
  let phase = 'creating runner';
  onTestFailed(({ signal }) => {
    console.error('Registry lifecycle failure', {
      file,
      config,
      name,
      phase,
      elapsedMs: Math.round(performance.now() - started),
      aborted: signal.aborted,
    });
  });
  const runner = await createRegistryRunner(temp, file, `^${name}$`, config, {
    onTestModuleCollected: () => {
      phase = 'module collected';
    },
    onTestCaseReady: () => {
      phase = 'consumer running';
    },
    onTestCaseResult: () => {
      phase = 'consumer finished';
    },
    onHookStart: ({ name: hookName }) => {
      phase = `${hookName} running`;
    },
    onHookEnd: ({ name: hookName }) => {
      phase = `${hookName} finished`;
    },
  });
  try {
    phase = 'starting runner';
    const result = await runner.start();
    expect(result.unhandledErrors).toEqual([]);
    testModules = result.testModules;
  } finally {
    phase = 'closing runner';
    await runner.close();
    phase = 'runner closed';
  }
  expect(
    testModules.map((module) => ({
      file: relative(root, module.moduleId).split(sep).join('/'),
      errors: module.errors().map(({ message }) => message),
    })),
  ).toEqual([{ file, errors: [] }]);
  const executed = testModules
    .flatMap((module) => [...module.children.allTests()])
    .filter((testCase) => testCase.name === name);
  expect(
    executed.map((testCase) => ({
      name: testCase.name,
      state: testCase.result().state,
      errors: testCase.result().errors?.map(({ message }) => message) ?? [],
    })),
  ).toEqual([{ name, state: 'passed', errors: [] }]);
  for (const testCase of executed) {
    const directories = testCase.meta().authorityRegistryDirectories;
    if (directories === undefined) throw new Error(`No registry observation recorded for ${name}`);
    for (const directory of directories) allocated.add(directory);
  }
  return allocated;
}

test.each([
  {
    consumer: 'folder host',
    file: helperFixture,
    name: 'folder host acquires in the authority registry it is given',
    config: scriptsConfig,
  },
  {
    consumer: 'integration server',
    file: helperFixture,
    name: 'integration server uses the shared authority registry',
    config: scriptsConfig,
  },
  {
    consumer: 'restartable server',
    file: helperFixture,
    name: 'restartable server uses the shared authority registry',
    config: scriptsConfig,
  },
  {
    consumer: 'nested project authority',
    file: 'packages/node-sqlite-host/src/nested-content-authority.test.ts',
    name: 'hosts whose content folders nest refuse each other until the first closes, parent host first',
    config: 'packages/node-sqlite-host/vitest.config.ts',
  },
])(
  'Vitest releases the shared authority registry after $consumer completes',
  async ({ file, name, config }) => {
    await withTempDir('ok-registry-lifecycle-', async (temp) => {
      const allocated = await runConsumer(temp, file, name, config);
      expect(allocated.size).toBeGreaterThan(0);
      expect([...allocated].filter((directory) => existsSync(directory))).toEqual([]);
    });
  },
);

test('Vitest leaves no authority directory when every importing fixture test is filtered out', async () => {
  await withTempDir('ok-registry-filtered-', async (temp) => {
    const previousExitCode = process.exitCode;
    const runner = await createRegistryRunner(
      temp,
      helperFixture,
      '^no authority fixture test has this name$',
      scriptsConfig,
      {},
    );
    try {
      const result = await runner.start();
      expect(result.unhandledErrors).toEqual([]);
      expect(
        result.testModules.map((module) => ({
          file: relative(root, module.moduleId).split(sep).join('/'),
          state: module.state(),
          errors: module.errors(),
          cases: [...module.children.allTests()].map((testCase) => ({
            name: testCase.name,
            state: testCase.result().state,
          })),
        })),
      ).toEqual([
        {
          file: helperFixture,
          state: 'skipped',
          errors: [],
          cases: [
            {
              name: 'folder host acquires in the authority registry it is given',
              state: 'skipped',
            },
            { name: 'integration server uses the shared authority registry', state: 'skipped' },
            { name: 'restartable server uses the shared authority registry', state: 'skipped' },
          ],
        },
      ]);
    } finally {
      try {
        await runner.close();
      } finally {
        process.exitCode = previousExitCode;
      }
    }
    expect(readdirSync(temp).filter((entry) => entry.startsWith('ok-test-authority-'))).toEqual([]);
  });
});

test('Vitest leaves no authority directory after an importing fixture fails collection', async () => {
  await withTempDir('ok-registry-collection-', async (temp) => {
    const file = relative(
      root,
      fileURLToPath(
        new URL('./fixtures/server-authority-collection-failure.fixture.ts', import.meta.url),
      ),
    )
      .split(sep)
      .join('/');
    const previousExitCode = process.exitCode;
    const runner = await createRegistryRunner(temp, file, '.*', scriptsConfig, {});
    try {
      const result = await runner.start();
      expect(result.unhandledErrors).toEqual([]);
      expect(
        result.testModules.map((module) => ({
          file: relative(root, module.moduleId).split(sep).join('/'),
          state: module.state(),
          errors: module.errors().map(({ message, cause }) => ({ message, cause })),
          cases: [...module.children.allTests()],
        })),
      ).toEqual([
        {
          file,
          state: 'failed',
          errors: [
            {
              message: 'Registry fixture collection failed after import',
              cause: expect.stringContaining(join(temp, 'ok-test-authority-')),
            },
          ],
          cases: [],
        },
      ]);
    } finally {
      try {
        await runner.close();
      } finally {
        process.exitCode = previousExitCode;
      }
    }
    expect(readdirSync(temp).filter((entry) => entry.startsWith('ok-test-authority-'))).toEqual([]);
  });
});

test.each([
  scriptsConfig,
  serverConfig,
  'packages/app/vitest.config.ts',
  'packages/cli/vitest.config.ts',
])('Vitest releases the shared authority registry under %s', async (config) => {
  await withTempDir('ok-registry-config-', async (temp) => {
    const allocated = await runConsumer(
      temp,
      helperFixture,
      'folder host acquires in the authority registry it is given',
      config,
    );
    expect(allocated.size).toBeGreaterThan(0);
    expect([...allocated].filter((directory) => existsSync(directory))).toEqual([]);
  });
});
