import assert from 'node:assert/strict';
import { Hocuspocus } from '@hocuspocus/server';
import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { listenBrainCollab } from '../../../server/src/brain-collab.test-helper';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { createConnectivityRetry } from '../lib/connectivity-retry';
import { noteServerLost } from '../lib/server-reachability';
import { ProviderPool } from './provider-pool';
import { getSyncTimeoutMs, syncPromise } from './sync-promise';

test('the first recovery attempt opens the selected uncached document on the reconnected socket', {
  timeout: 2 * getSyncTimeoutMs(),
}, async ({ onTestFinished }) => {
  const target = 'uncached';
  const content = 'Selected while disconnected';
  const server = new Hocuspocus({
    quiet: true,
    async onLoadDocument({ documentName, document }) {
      if (documentName === target) document.getText('source').insert(0, content);
    },
  });
  const listener = await listenBrainCollab((socket, request) =>
    server.handleConnection(socket, request),
  );
  onTestFinished(() => listener.close());
  onTestFinished(noteServerLost);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      Event,
      CustomEvent,
      location: new URL(`http://127.0.0.1:${listener.port}/workspace/brain`),
    }),
  );
  onTestFinished(() => vi.unstubAllGlobals());

  let beforeSocketOpen: (() => void) | undefined;
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      this.once('open', () => beforeSocketOpen?.());
    }
  }
  const session = new CollaborationSession(
    `ws://127.0.0.1:${listener.port}`,
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: Socket },
    },
  );
  onTestFinished(() => session.dispose());
  const pool = new ProviderPool(2, { session, backgroundSync: true });
  onTestFinished(() => pool.dispose());
  pool.setActivityPaths(new Set(['control', target]));
  const control = pool.open('control');
  assert(control);
  await syncPromise('control', control.provider);

  const disconnected = Promise.withResolvers<void>();
  session.websocket.on('disconnect', () => disconnected.resolve());
  session.websocket.disconnect();
  await disconnected.promise;
  const previous = pool.open(target);
  assert(previous);
  pool.setActive(target);
  expect(previous.provider.synced).toBe(false);

  const opened = Promise.withResolvers<string>();
  const retry = createConnectivityRetry(() => {
    pool.recycle(target);
    const current = pool.getActive();
    if (current?.documentPath !== target) {
      opened.reject(new Error('The selected document is no longer active'));
      return;
    }
    opened.resolve(
      syncPromise(target, current.provider).then(() =>
        current.provider.document.getText('source').toString(),
      ),
    );
  });
  onTestFinished(retry.dispose);
  beforeSocketOpen = retry.failed;

  await expect(opened.promise).resolves.toBe(content);
  await expect
    .poll(() => pool.documentPathsUncommitted(), { timeout: getSyncTimeoutMs() })
    .toEqual([]);
});
