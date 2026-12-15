import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { attachSystemDocSubscriber } from './renderer-harness.test-helper';
import { cliFetch, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('harness CC1 files-channel subscriber', () => {
  test('a rename mutation produces an awaitable files tick', async () => {
    const pool = new ProviderPool(3, `${server.wsUrl}/collab`);
    const sub = attachSystemDocSubscriber(pool, server.port);
    try {
      await sub.ready;
      await wait(300);
      const baseline = sub.filesSignals.length;

      const res = await cliFetch(`${server.baseUrl}/api/rename-path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'file',
          fromPath: 'test-doc.md',
          toPath: 'files-tick-renamed.md',
        }),
      });
      expect(res.status).toBe(200);

      const tick = await sub.waitForFilesTick({ after: baseline });
      expect(tick.v).toBe(1);
      expect(tick.ch).toBe('files');
      expect(tick.seq).toBeGreaterThanOrEqual(1);

      expect(sub.filesSignals.every((s) => s.ch === 'files')).toBe(true);
    } finally {
      await sub.dispose();
      pool.dispose();
    }
  });
});
