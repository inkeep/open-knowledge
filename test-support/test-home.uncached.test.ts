import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, onTestFinished, test } from 'vitest';
import type { ViteUserConfig } from 'vitest/config';
import { createVitest, type TestModule } from 'vitest/node';
import { z } from 'zod';
import { createViteStartupRequest } from '../packages/app/tests/stress/_helpers/server-process.ts';
import { createWorkerSandbox } from '../packages/app/tests/stress/_helpers/worker-sandbox.ts';
import { spawnWorkerServerCommand } from '../packages/app/tests/stress/_helpers/worker-server-command.ts';
import { withTempDir } from './temp-dir.test-helper.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = fileURLToPath(new URL('./test-home-observation.fixture.ts', import.meta.url));
const fixtureName = 'worker and native children use owned app homes';

type ConsumerProject = ViteUserConfig & {
  extends?: unknown;
  test: NonNullable<ViteUserConfig['test']> & { name?: string };
};

async function loadConsumer(path: string): Promise<ViteUserConfig> {
  const loaded: { default: ViteUserConfig; okVitestBase?: ViteUserConfig } = await import(
    pathToFileURL(path).href
  );
  const config = loaded.okVitestBase ?? loaded.default;
  const projects = config.test?.projects;
  if (!Array.isArray(projects)) return config;
  const declared = projects as ConsumerProject[];
  const project = declared.find((candidate) => candidate.test.name === 'shared');
  if (project === undefined) throw new Error(`${path} has no shared consumer project`);
  const { extends: _extends, ...options } = project;
  return options;
}

async function runHomeObservation(
  config: string,
  fixtureName: string,
  fixturePath = fixture,
): Promise<void> {
  await withTempDir('ok-home-launch-', async (launchHome) => {
    const configPath = join(root, config);
    const projectRoot = dirname(configPath);
    const consumer = await loadConsumer(configPath);
    const runner = await createVitest(
      {
        root: projectRoot,
        config: false,
        watch: false,
        include: [relative(projectRoot, fixturePath).split(sep).join('/')],
        testNamePattern: `^${fixtureName}$`,
        pool: 'forks',
        env: { HOME: launchHome, USERPROFILE: launchHome },
        provide: { fixtureLaunchingHome: launchHome },
      },
      consumer,
    );
    let modules: TestModule[] = [];
    try {
      const result = await runner.start();
      expect(result.unhandledErrors).toEqual([]);
      modules = result.testModules;
    } finally {
      await runner.close();
    }
    expect(modules.map((module) => module.errors().map(({ message }) => message))).toEqual([[]]);
    const cases = modules.flatMap((module) => [...module.children.allTests()]);
    expect(
      cases.map((testCase) => ({
        name: testCase.name,
        state: testCase.result().state,
        errors: testCase.result().errors?.map(({ message }) => message) ?? [],
      })),
    ).toEqual([{ name: fixtureName, state: 'passed', errors: [] }]);
  });
}

test.each([
  { consumer: 'common Node', config: 'test-support/vitest.base.ts' },
  { consumer: 'app Node', config: 'packages/app/vitest.node.config.ts' },
  { consumer: 'CLI', config: 'packages/cli/vitest.config.ts' },
  { consumer: 'node-sqlite-host', config: 'packages/node-sqlite-host/vitest.config.ts' },
])('Vitest owns worker and native-child homes for $consumer', async ({ config }) => {
  await runHomeObservation(config, fixtureName);
});

test('scenario HOME overrides preserve native account-home selection', async () => {
  await runHomeObservation(
    'test-support/vitest.base.ts',
    'scenario HOME overrides preserve the account-home namespace',
    fileURLToPath(new URL('./test-home-override.fixture.ts', import.meta.url)),
  );
});

test('shared server launcher owns its native child homes', async () => {
  const sandbox = createWorkerSandbox('ok-launch-home-');
  onTestFinished(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const request = createViteStartupRequest('127.0.0.1');
  onTestFinished(request.dispose);
  const child = spawnWorkerServerCommand({
    request,
    workerServerEnv: {},
    sandbox,
    viteCacheDir: join(sandbox.root, 'vite'),
    serverLog: { path: join(sandbox.root, 'server.log'), fd: 1 },
    serving: {
      kind: 'production-shell',
      launch: {
        mode: 'production',
        command: process.execPath,
        args: [
          '--input-type=module',
          '-e',
          "import { homedir, userInfo } from 'node:os'; process.stdout.write(JSON.stringify({ home: homedir(), accountHome: userInfo().homedir }));",
        ],
      },
    },
    command: null,
    reapMs: 1,
    stopMs: 2,
  });
  const closed = once(child, 'close');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output += chunk;
  });
  const [code, signal] = await closed;
  expect({ code, signal }).toEqual({ code: 0, signal: null });
  const homes = z.object({ home: z.string(), accountHome: z.string() }).parse(JSON.parse(output));
  for (const home of Object.values(homes)) {
    const location = relative(sandbox.root, home);
    expect(location).not.toMatch(/^\.\.(?:[/\\]|$)/);
  }
});
