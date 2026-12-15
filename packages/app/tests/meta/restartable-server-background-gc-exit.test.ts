import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { SHUTDOWN_TIMEOUT_MS } from '../../../node-sqlite-host/src/shutdown.ts';
import {
  createRestartableServer,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  testTimeoutForPhases,
} from '../integration/restartable-server.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from '../integration/test-harness.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

const STRESS_FLAG = '--stress-concurrent-allocation';
const observeRestartWorker = vi.hoisted(() => vi.fn<(worker: ChildProcess) => void>());

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: (...args: Parameters<typeof original.spawn>) => {
      const argv = Array.isArray(args[1]) ? args[1] : [];
      if (!argv.some((arg) => arg.endsWith('restartable-host-worker.test-helper.ts')))
        return original.spawn(...args);
      const worker = original.spawn(args[0], [STRESS_FLAG, ...argv], args[2] ?? {});
      observeRestartWorker(worker);
      return worker;
    },
  };
});

test(
  'a restart fixture projects its default page after late readiness',
  async () => {
    const now = performance.now.bind(performance);
    const lateOpeningAt = now() + HARNESS_BOOT_TIMEOUT_MS - SHUTDOWN_TIMEOUT_MS / 2;
    const clock = vi.spyOn(performance, 'now');
    onTestFinished(() => {
      observeRestartWorker.mockReset();
      clock.mockRestore();
    });
    let advancedAtReadiness = false;
    observeRestartWorker.mockImplementationOnce((worker) => {
      worker.prependOnceListener('message', () => {
        const advance = Math.max(0, lateOpeningAt - now());
        clock.mockImplementation(() => now() + advance);
        advancedAtReadiness = true;
      });
    });

    const projectedPage = createRestartableServer().then((server) => {
      clock.mockRestore();
      onTestFinished(() => server.shutdown());
      expect(advancedAtReadiness).toBe(true);
      return readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8');
    });
    await expect(projectedPage).resolves.toBe('');
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

test(
  'a restart worker exits once its close finishes while V8 background work waits for a collection',
  async () => {
    await withTempDir('ok-restart-background-gc-', async (dir) => {
      const moduleRequire = createRequire(import.meta.url);
      const hostModule = pathToFileURL(
        moduleRequire.resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
      ).href;
      const modulePath = join(dir, 'collection-at-exit.mjs');
      const witness = join(dir, 'collection-at-exit.json');
      const drained = join(dir, 'queued-work-completed.json');
      writeFileSync(
        modulePath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `import { pbkdf2, pbkdf2Sync } from 'node:crypto';`,
          `import { startLocalFolderHost as realHost } from ${JSON.stringify(hostModule)};`,
          `function holdThreadpoolAndFillOldGeneration() {`,
          `  const probe = 200000;`,
          `  const started = process.hrtime.bigint();`,
          `  pbkdf2Sync('a', 'b', probe, 64, 'sha512');`,
          `  const perIteration = Number(process.hrtime.bigint() - started) / probe;`,
          `  pbkdf2('a', 'b', Math.ceil(2e9 / perIteration), 64, 'sha512', () => {`,
          `    writeFileSync(${JSON.stringify(drained)}, JSON.stringify({ pid: process.pid }));`,
          `  });`,
          `  for (let index = 0; index < 40; index++) new Array(100000).fill(index);`,
          `  writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ pid: process.pid, execArgv: process.execArgv }));`,
          `}`,
          `export async function startLocalFolderHost(options) {`,
          `  const host = await realHost(options);`,
          `  return {`,
          `    ...host,`,
          `    close: async () => {`,
          `      await host.close();`,
          `      holdThreadpoolAndFillOldGeneration();`,
          `    },`,
          `  };`,
          `}`,
        ].join('\n'),
      );
      vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', pathToFileURL(modulePath).href);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const server = await createRestartableServer();
      onTestFinished(async () => {
        server.killNetwork();
        await server.exited;
      });
      await server.shutdown();
      expect(JSON.parse(readFileSync(witness, 'utf8'))).toEqual({
        pid: server.pid,
        execArgv: expect.arrayContaining([STRESS_FLAG]),
      });
      expect(existsSync(drained)).toBe(true);
      expect(JSON.parse(readFileSync(drained, 'utf8'))).toEqual({ pid: server.pid });
      expect(await server.exited).toEqual({ code: 0, signal: null });
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);
