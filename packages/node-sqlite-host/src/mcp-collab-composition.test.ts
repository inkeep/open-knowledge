import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import * as Y from 'yjs';
import { syncUpdateFrame } from './collab-frame.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

async function openCollab(port: number): Promise<WsClient> {
  const ws = new WsClient(`ws://127.0.0.1:${port}/collab`);
  await new Promise<void>((resolvePromise, reject) => {
    ws.once('open', () => resolvePromise());
    ws.once('error', reject);
  });
  return ws;
}

let rig: FolderHostRig;
let mcpBase: string;

beforeAll(async () => {
  rig = await bootFolderHostRig();
  mcpBase = `${rig.url}/brain-mcp`;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('MCP over the folder host listener (real handlers, no stubs)', () => {
  test('initialize → tools/list round-trip returns the tool set', async () => {
    const client = await connectFetchMcpClient(mcpBase, fetch);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(['search', 'exec']));
    } finally {
      await client.close();
    }
  }, 30_000);

  test('tools/call exec write lands a real document, observable over the API', async () => {
    const client = await connectFetchMcpClient(mcpBase, fetch);
    try {
      const result = await client.callTool({
        name: 'exec',
        arguments: { command: "printf 'written via mcp\\n' > mcp-written-note.md" },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    } finally {
      await client.close();
    }

    const doc = await fetch(
      `http://127.0.0.1:${rig.port}/v1/brains/local/documents/content?path=mcp-written-note.md`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(doc.status).toBe(200);
    const content = ((await doc.json()) as { content: string }).content;
    expect(content).toContain('written via mcp');
  }, 30_000);

  test('no server-initiated streaming surface: GET /brain-mcp is a 405', async () => {
    const res = await fetch(mcpBase, {
      method: 'GET',
      headers: { 'openknowledge-connection-type': 'cli', ...JSON_HEADERS },
    });
    expect(res.status).toBe(405);
    expect(await res.text()).toContain('method-not-allowed');
  });
});

describe('collab connection lifecycle over the folder host listener', () => {
  test('a raw client joins, hard-drops, and rejoins; each upgrade is admitted and the server survives', async () => {
    const seed = new Y.Doc();
    seed.getText('source').insert(0, 'collab payload\n');
    const update = Y.encodeStateAsUpdate(seed);
    const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const ws1 = await openCollab(rig.port);
    let ws1ClosedEarly = false;
    ws1.once('close', () => {
      ws1ClosedEarly = true;
    });
    ws1.send(syncUpdateFrame('collab-reconnect-doc', update));
    await settle(300);
    expect(ws1ClosedEarly).toBe(false);

    ws1.terminate();
    await settle(100);

    const ws2 = await openCollab(rig.port);
    let ws2ClosedEarly = false;
    ws2.once('close', () => {
      ws2ClosedEarly = true;
    });
    ws2.send(syncUpdateFrame('collab-reconnect-doc', update));
    await settle(300);
    expect(ws2ClosedEarly).toBe(false);
    ws2.terminate();

    const health = await fetch(`http://127.0.0.1:${rig.port}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(health.status).toBe(200);
  }, 30_000);
});
