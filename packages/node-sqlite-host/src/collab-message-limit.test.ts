import { setTimeout as wait } from 'node:timers/promises';
import { LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { getMetrics, resetMetrics } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import { syncUpdateFrame } from './collab-frame.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const rigs: FolderHostRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

async function bootTestServer(): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig({ 'test-doc.md': '# Test doc\n' });
  rigs.push(rig);
  return rig;
}

function makeOversizedSyncUpdate(documentPath: string, payloadBytes: number): Uint8Array {
  return syncUpdateFrame(documentPath, Buffer.alloc(payloadBytes));
}

function waitForClose(ws: WsClient, timeoutMs: number): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`WebSocket did not close within ${timeoutMs}ms`));
    }, timeoutMs);
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      resolve({ code, reason: reason.toString() });
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

describe('collab WebSocket message size limits', () => {
  test('a frame of exactly the collaboration message limit is accepted', async () => {
    resetMetrics();
    const booted = await bootTestServer();

    const payloadBytes = LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT - 14;
    const frame = makeOversizedSyncUpdate('test-doc', payloadBytes);
    expect(frame.byteLength).toBe(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT);

    const ws = new WsClient(`ws://127.0.0.1:${booted.port}/collab`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    try {
      let closedEarly = false;
      ws.once('close', () => {
        closedEarly = true;
      });
      ws.send(frame);
      await wait(300);

      expect(closedEarly).toBe(false);
      expect(getMetrics().collabMessageTooLargeCount).toBe(0);

      const response = await fetch(`http://127.0.0.1:${booted.port}/healthz`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        signal: AbortSignal.timeout(1_000),
      });
      expect(response.ok).toBe(true);
    } finally {
      if (ws.readyState === WsClient.OPEN || ws.readyState === WsClient.CONNECTING) {
        ws.terminate();
      }
    }
  });

  test('oversized Yjs sync update is rejected before it can monopolize the server event loop', async () => {
    resetMetrics();
    const booted = await bootTestServer();

    const beforeRead = await fetch(
      `http://127.0.0.1:${booted.port}/v1/brains/local/documents/content?path=test-doc.md`,
      { headers: { 'openknowledge-connection-type': 'cli' }, signal: AbortSignal.timeout(1_000) },
    );
    expect(beforeRead.ok).toBe(true);
    expect((await beforeRead.json()).content).toBe('# Test doc\n');

    const ws = new WsClient(`ws://127.0.0.1:${booted.port}/collab`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    try {
      const closePromise = waitForClose(ws, 1_000);
      ws.send(makeOversizedSyncUpdate('test-doc', 2 * 1024 * 1024));
      const close = await closePromise;

      expect(close.code).toBe(1009);
      expect(getMetrics().collabMessageTooLargeCount).toBe(1);

      const response = await fetch(`http://127.0.0.1:${booted.port}/healthz`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        signal: AbortSignal.timeout(1_000),
      });
      expect(response.ok).toBe(true);

      const afterRead = await fetch(
        `http://127.0.0.1:${booted.port}/v1/brains/local/documents/content?path=test-doc.md`,
        { headers: { 'openknowledge-connection-type': 'cli' }, signal: AbortSignal.timeout(1_000) },
      );
      expect(afterRead.ok).toBe(true);
      expect((await afterRead.json()).content).toBe('# Test doc\n');

      await wait(0);
    } finally {
      if (ws.readyState === WsClient.OPEN || ws.readyState === WsClient.CONNECTING) {
        ws.terminate();
      }
    }
  });
});
