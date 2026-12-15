import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { earlierBackgroundProcessAdvice } from '../../brain/running-product.ts';
import { createCloudPipe } from '../../mcp/brain/pipe.ts';
import { createGatewayClient } from './gateway-client.ts';

const inspected = vi.hoisted(() => ({ states: [] as { kind: 'none' }[] }));

vi.mock('@inkeep/openknowledge-core/server', async (original) => ({
  ...(await original<typeof import('@inkeep/openknowledge-core/server')>()),
  inspectLiveGateway: async () => inspected.states.shift() ?? { kind: 'older', pid: 4242 },
}));

const homes: string[] = [];

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function olderHostHome() {
  const home = mkdtempSync(join(tmpdir(), 'ok-older-gateway-'));
  homes.push(home);
  return { home, paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home) };
}

const olderRefusal = () =>
  `The ${DESKTOP_PRODUCTS.cloud.productName} background process (pid 4242) is older than this CLI, so nothing ran. ${earlierBackgroundProcessAdvice()}`;

test('a background process that speaks only an older control protocol is refused as older with the restart advice, and none is launched beside it', async () => {
  let launches = 0;
  const gateways = createGatewayClient({
    paths: olderHostHome().paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      return undefined;
    },
  });
  expect(await gateways.live()).toBeNull();
  expect(await gateways.start()).toEqual({
    kind: 'failed',
    code: 'older',
    cause: olderRefusal(),
  });
  expect(launches).toBe(0);
});

test('an older background process that takes over while a launch waits is refused as older at once, not waited out as a start that never came up', async () => {
  inspected.states.push({ kind: 'none' });
  let launches = 0;
  const gateways = createGatewayClient({
    paths: olderHostHome().paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      return undefined;
    },
    waitMs: 60_000,
  });
  expect(await gateways.start()).toEqual({
    kind: 'failed',
    code: 'older',
    cause: olderRefusal(),
  });
  expect(launches).toBe(1);
});

test('an agent call that meets an older background process answers server-outdated that is not retryable, as a call it does not serve does', async () => {
  const { home, paths } = olderHostHome();
  let launches = 0;
  const pipe = createCloudPipe({
    startupCwd: home,
    paths,
    launch: () => {
      launches++;
      return undefined;
    },
    waitMs: 300,
    pollMs: 100,
    appSignedIn: () => true,
    createFallback: () => ({
      list: async () => [],
      call: async () => ({ content: [{ type: 'text' as const, text: 'in-process' }] }),
      close: async () => undefined,
    }),
  });
  try {
    const answered = await pipe.relay.call({
      tool: 'brains',
      arguments: {},
      client: undefined,
      readOnly: true,
      signal: new AbortController().signal,
    });
    expect(answered?.structuredContent).toEqual({
      error: { code: 'server-outdated', message: olderRefusal(), retryable: false },
    });
    expect(launches).toBe(0);
  } finally {
    await pipe.brains.close();
  }
});
