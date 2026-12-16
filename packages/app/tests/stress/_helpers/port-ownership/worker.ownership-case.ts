import { test as base, expect } from '@playwright/test';
import type { WorkerServer } from '../fixtures.ts';
import { launchOwnedWorkerServer } from '../reuse/owned-dev-server.ts';
import { WORKER_ALLOWANCE_WITHOUT_WARMUP_MS } from './owned-worker-deadlines.test-helper.ts';

const test = base.extend<object, { workerServer: WorkerServer }>({
  workerServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring pattern for the fixtures arg.
    async ({}, use, workerInfo) => {
      const server = await launchOwnedWorkerServer({
        label: `port-ownership-w${workerInfo.workerIndex}`,
        workerServerEnv: {},
        serving: { kind: 'dev-server' },
      });
      try {
        await use({
          port: server.identity.port,
          baseURL: server.baseURL,
          contentDir: server.contentDir,
        });
      } finally {
        await server.release();
      }
    },
    { scope: 'worker', timeout: WORKER_ALLOWANCE_WITHOUT_WARMUP_MS },
  ],
});

test('owned worker server owns its advertised endpoint', async ({ workerServer }) => {
  const response = await fetch(`${workerServer.baseURL}/v1/brains/local/bootstrap`);
  expect(response.ok).toBe(true);
  const config = (await response.json()) as { port: number };
  expect(config.port).toBe(workerServer.port);
});
