import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, describe, expect, test } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import { toBroadcasterKey } from '../../server/src/agent-id.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

async function poll<T>(
  read: () => T,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  while (!predicate(last) && Date.now() < deadline) {
    await wait(intervalMs);
    last = read();
  }
  return last;
}

const rigs: FolderHostRig[] = [];

async function bootTestServer(): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig({ 'test-doc.md': '' }, { keepaliveGraceMs: 100 });
  rigs.push(rig);
  return rig;
}

afterAll(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

describe('keepalive WS upgrade → setPresence bootstrap', () => {
  test('a keepalive arriving after a write preserves the written document and mode', async () => {
    const rig = await bootTestServer();
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'late-bootstrap';
    const key = toBroadcasterKey(connectionId);
    broadcaster.setPresence(key, {
      displayName: 'Claude',
      icon: 'terminal',
      color: '#abcdef',
      currentDoc: 'written-page',
      mode: 'writing',
      ts: Date.now(),
    });
    const ws = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?connectionId=${connectionId}&displayName=Claude&clientName=claude-code&colorSeed=Claude`,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      expect(broadcaster.getPresenceMap()[key]).toMatchObject({
        currentDoc: 'written-page',
        mode: 'writing',
      });
    } finally {
      ws.close();
    }
  });

  test('opening a keepalive WS with identity params publishes a presence entry', async () => {
    const rig = await bootTestServer();
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'bootstrap-claude-code';
    const presenceKey = toBroadcasterKey(connectionId);

    expect(broadcaster.getPresenceMap()[presenceKey]).toBeUndefined();

    const ws = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive` +
        `?pid=${process.pid}` +
        `&connectionId=${connectionId}` +
        `&displayName=${encodeURIComponent('Claude')}` +
        `&clientName=${encodeURIComponent('claude-code')}` +
        `&colorSeed=${encodeURIComponent('Claude')}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });

    const map = await poll(
      () => broadcaster.getPresenceMap(),
      (m) => presenceKey in m,
      500,
      10,
    );
    const entry = map[presenceKey];
    expect(entry).toBeDefined();
    expect(entry?.displayName).toBe('Claude');
    expect(typeof entry?.icon).toBe('string');
    expect(entry?.icon.length).toBeGreaterThan(0);
    expect(typeof entry?.color).toBe('string');
    expect(entry?.color.length).toBeGreaterThan(0);
    expect(entry?.currentDoc).toBe('(connected)');
    expect(entry?.mode).toBe('idle');
    expect(entry?.ts).toBeGreaterThan(0);

    ws.close();
  });

  test('legacy keepalive URL without identity params does NOT bootstrap an entry', async () => {
    const rig = await bootTestServer();
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'legacy-no-identity';
    const presenceKey = toBroadcasterKey(connectionId);

    const ws = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?pid=${process.pid}&connectionId=${connectionId}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    await wait(50);
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeUndefined();
    ws.close();
  });

  test('partial identity (clientName missing) does NOT bootstrap an entry', async () => {
    const rig = await bootTestServer();
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'partial-identity';
    const presenceKey = toBroadcasterKey(connectionId);

    const ws = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive` +
        `?pid=${process.pid}` +
        `&connectionId=${connectionId}` +
        `&displayName=${encodeURIComponent('Claude')}` +
        `&colorSeed=${encodeURIComponent('Claude')}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    await wait(50);
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeUndefined();
    ws.close();
  });

  test('reconnect during grace window with identity preserves the entry', async () => {
    const rig = await bootTestServer();
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'reconnect-bootstrap';
    const presenceKey = toBroadcasterKey(connectionId);
    const baseQuery =
      `?pid=${process.pid}` +
      `&connectionId=${connectionId}` +
      `&displayName=${encodeURIComponent('Claude')}` +
      `&clientName=${encodeURIComponent('claude')}` +
      `&colorSeed=${encodeURIComponent('Claude')}`;

    const ws1 = new WsClient(`ws://127.0.0.1:${rig.port}/collab/keepalive${baseQuery}`);
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', (err) => reject(err));
    });
    await poll(
      () => broadcaster.getPresenceMap(),
      (m) => presenceKey in m,
      500,
      10,
    );
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeDefined();
    ws1.close();

    await wait(30);
    const ws2 = new WsClient(`ws://127.0.0.1:${rig.port}/collab/keepalive${baseQuery}`);
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', (err) => reject(err));
    });
    await wait(200);
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeDefined();
    ws2.close();
  });
});
