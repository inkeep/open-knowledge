import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { withTempDir } from '../temp-dir.test-helper.ts';
import {
  RESTART_SHUTDOWN_TIMEOUT_MS,
  testTimeoutForPhases,
} from './restartable-server.test-helper.ts';
import { createRestartableServer, HARNESS_BOOT_TIMEOUT_MS } from './test-harness';

test(
  'stalled shutdown reports the owned worker, pending close and live resources',
  async () => {
    await withTempDir('ok-restart-shutdown-diagnostics-', async (dir) => {
      const modulePath = join(dir, 'held-close.mjs');
      const reached = join(dir, 'close-reached');
      const moduleRequire = createRequire(import.meta.url);
      const hostModule = pathToFileURL(
        moduleRequire.resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
      ).href;
      writeFileSync(
        modulePath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `import { startLocalFolderHost as realHost } from ${JSON.stringify(hostModule)};`,
          `function hold(phase) {`,
          `  writeFileSync(${JSON.stringify(reached)}, String(process.pid) + ':' + phase);`,
          `  return new Promise(() => {});`,
          `}`,
          `export async function startLocalFolderHost(options) {`,
          `  const host = await realHost(options);`,
          `  return { ...host, close: () => hold('host.close') };`,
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
      const phase = 'host.close';
      const shutdown = server.shutdown();
      await expect(shutdown).rejects.toThrow('Restart server shutdown timed out');
      expect(await server.exited).toEqual({ code: null, signal: 'SIGKILL' });
      expect(readFileSync(reached, 'utf8')).toBe(`${server.pid}:${phase}`);
      await expect.soft(shutdown).rejects.toThrow(new RegExp(`\\bpid["\\s:=]+${server.pid}\\b`));
      await expect.soft(shutdown).rejects.toThrow(phase);
      await expect.soft(shutdown).rejects.toThrow('TCPServerWrap');
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);
