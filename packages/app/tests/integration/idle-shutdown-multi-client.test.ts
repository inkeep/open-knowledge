import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { defaultScheduler } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import * as idleShutdown from '../../../server/src/idle-shutdown.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { prepareStoreBackedSandbox, type StoreBackedSandbox, waitForSync } from './test-harness.ts';

const fixtureHome = vi.hoisted(() => ({ path: '' }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => fixtureHome.path,
}));

const IDLE_SHUTDOWN_MS = 400;
const WS_CLOSE_SETTLE_MS = 150;

interface IdleHost {
  readonly port: number;
  readonly httpServer: Server;
  readonly lockPath: string;
}

let folderHost: { readonly close: () => Promise<void> } | null = null;
let sandbox: StoreBackedSandbox | null = null;
let served: IdleHost | null = null;
let idleShutdownPromise: Promise<void> | undefined;
const clientsSynced = Promise.withResolvers<void>();

beforeAll(async () => {
  fixtureHome.path = realpathSync(mkdtempSync(join(tmpdir(), 'ok-idle-home-')));
  const attachIdleShutdown = idleShutdown.attachIdleShutdown;
  const attachSpy = vi.spyOn(idleShutdown, 'attachIdleShutdown').mockImplementation((options) =>
    attachIdleShutdown({
      ...options,
      scheduler: {
        ...defaultScheduler,
        setTimeout: (callback, ms) =>
          defaultScheduler.setTimeout(() => {
            void clientsSynced.promise.then(callback);
          }, ms),
      },
    }),
  );
  sandbox = prepareStoreBackedSandbox({}, 0, 'createTestServer');
  const { startLocalFolderHost } = await import(
    '@inkeep/openknowledge-node-sqlite-host/local-folder'
  );
  const host = await startLocalFolderHost({
    ...sandbox.hostOptions,
    idleShutdownMs: IDLE_SHUTDOWN_MS,
    onIdle: () => {
      idleShutdownPromise = host.close();
    },
  });
  folderHost = host;
  await host.opening;
  await sandbox.seedDefaultDocument(host.port);
  served = {
    port: host.port,
    httpServer: host.httpServer,
    lockPath: join(host.lockDir, 'server.lock'),
  };
  expect(attachSpy).toHaveBeenCalledOnce();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  try {
    await (idleShutdownPromise ?? folderHost?.close());
  } finally {
    vi.restoreAllMocks();
    await sandbox?.remove();
    rmSync(fixtureHome.path, { recursive: true, force: true });
  }
});

test('closing spawning editor leaves sibling editor connected; idle-shutdown fires only when both disconnect', async () => {
  const server = served;
  if (server === null) {
    throw new Error('the server under test did not initialize');
  }
  const { port, lockPath } = server;

  const docA = `idle-multi-a-${crypto.randomUUID()}.md`;
  const docB = `idle-multi-b-${crypto.randomUUID()}.md`;
  const yDocA = new Y.Doc();
  const yDocB = new Y.Doc();
  const providerA = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: docA,
    document: yDocA,
    autoConnect: true,
  });
  onTestFinished(() => {
    if (!yDocA.isDestroyed) {
      providerA.destroy();
      yDocA.destroy();
    }
  });
  const providerB = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: docB,
    document: yDocB,
    autoConnect: true,
  });
  onTestFinished(() => {
    if (!yDocB.isDestroyed) {
      providerB.destroy();
      yDocB.destroy();
    }
  });

  await expect(waitForSync(providerA)).resolves.toBeUndefined();
  await expect(waitForSync(providerB)).resolves.toBeUndefined();
  clientsSynced.resolve();

  expect(existsSync(lockPath)).toBe(true);

  providerA.destroy();
  yDocA.destroy();
  await wait(WS_CLOSE_SETTLE_MS);

  await wait(IDLE_SHUTDOWN_MS + 200);
  expect(existsSync(lockPath)).toBe(true);
  expect(providerB.isSynced).toBe(true);

  providerB.destroy();
  yDocB.destroy();

  const readDraining = (): boolean => {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf-8')) as { draining?: boolean };
      return parsed.draining === true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 5_000;
  while (!readDraining() && Date.now() < deadline) {
    await wait(25);
  }
  expect(readDraining()).toBe(true);

  const listenDeadline = Date.now() + 5_000;
  while (server.httpServer.listening && Date.now() < listenDeadline) {
    await wait(25);
  }
  expect(server.httpServer.listening).toBe(false);
});
