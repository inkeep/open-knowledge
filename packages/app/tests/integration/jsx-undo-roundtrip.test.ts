import { setTimeout as wait } from 'node:timers/promises';
import { normalizeBridge } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentUndo,
  agentWriteMdSession,
  assertBridgeInvariant,
  createTestClient,
  createTestServer,
  getServerState,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const STEP_MARKERS = ['STEP-ONE-BODY', 'STEP-TWO-BODY', 'STEP-THREE-BODY'];

function serverDoc(documentPath: string): NonNullable<ReturnType<typeof getServerState>> {
  const state = getServerState(server, documentPath);
  if (state === null) throw new Error(`the server has no loaded document ${documentPath}`);
  return state;
}

const MULTI_STEP_SEED = [
  '<Steps>',
  '',
  '<Step>',
  '',
  'STEP-ONE-BODY first.',
  '',
  '</Step>',
  '',
  '<Step>',
  '',
  'STEP-TWO-BODY second.',
  '',
  '</Step>',
  '',
  '<Step>',
  '',
  'STEP-THREE-BODY third.',
  '',
  '</Step>',
  '',
  '</Steps>',
  '',
].join('\n');

describe('O4 — undo round-trip on an indented multi-Step doc', () => {
  test('undo returns the source within tolerance, with no re-dirty after settle', async () => {
    const documentPath = `o4-jsx-${crypto.randomUUID()}.md`;
    const agentSuffix = `o4-${crypto.randomUUID().slice(0, 8)}`;
    await agentWriteMdSession(server, MULTI_STEP_SEED, {
      documentPath,
      agentId: agentSuffix,
      agentName: `A-${agentSuffix}`,
      position: 'replace',
    });
    await wait(600);

    const { ytext, fragment } = serverDoc(documentPath);
    const preEdit = ytext.toString();
    for (const m of STEP_MARKERS) expect(preEdit).toContain(m);

    const session = await agentWriteMdSession(server, '\n\nO4-UNDOABLE-EDIT paragraph.\n', {
      documentPath,
      agentId: agentSuffix,
      agentName: `A-${agentSuffix}`,
      position: 'append',
    });
    await wait(600);
    expect(ytext.toString()).toContain('O4-UNDOABLE-EDIT');

    await agentUndo(server, { documentPath, sessionId: session });
    await wait(400);

    const afterUndo = ytext.toString();
    expect(afterUndo).not.toContain('O4-UNDOABLE-EDIT');
    expect(normalizeBridge(afterUndo)).toBe(normalizeBridge(preEdit));
    for (const m of STEP_MARKERS) expect(afterUndo).toContain(m);

    await wait(600);
    expect(ytext.toString()).not.toContain('O4-UNDOABLE-EDIT');
    expect(normalizeBridge(ytext.toString())).toBe(normalizeBridge(preEdit));
    assertBridgeInvariant(ytext, fragment);
  }, 30_000);

  test('a concurrent peer edit survives the agent undo', async () => {
    const documentPath = `o4-peer-${crypto.randomUUID()}.md`;
    const agentSuffix = `o4p-${crypto.randomUUID().slice(0, 8)}`;
    await agentWriteMdSession(server, MULTI_STEP_SEED, {
      documentPath,
      agentId: agentSuffix,
      agentName: `A-${agentSuffix}`,
      position: 'replace',
    });
    await wait(600);

    const session = await agentWriteMdSession(server, '\n\nO4-AGENT-EDIT paragraph.\n', {
      documentPath,
      agentId: agentSuffix,
      agentName: `A-${agentSuffix}`,
      position: 'append',
    });
    await wait(400);

    const { ytext } = serverDoc(documentPath);
    const peer = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => peer.ytext.toString().includes('O4-AGENT-EDIT'), 5000);
      peer.doc.transact(() => {
        peer.ytext.insert(peer.ytext.length, '\n\nO4-PEER-KEYSTROKE survives.\n');
      });
      await pollUntil(() => ytext.toString().includes('O4-PEER-KEYSTROKE'), 5000);
      expect(ytext.toString()).toContain('O4-AGENT-EDIT');
      expect(ytext.toString()).toContain('O4-PEER-KEYSTROKE');

      await agentUndo(server, { documentPath, sessionId: session });
      await wait(400);

      const finalText = ytext.toString();
      expect(finalText).not.toContain('O4-AGENT-EDIT');
      expect(finalText).toContain('O4-PEER-KEYSTROKE');
      for (const m of STEP_MARKERS) expect(finalText).toContain(m);

      await pollUntil(() => !peer.ytext.toString().includes('O4-AGENT-EDIT'), 5000);
      const peerText = peer.ytext.toString();
      expect(peerText).toContain('O4-PEER-KEYSTROKE');
      for (const m of STEP_MARKERS) expect(peerText).toContain(m);
    } finally {
      await peer.cleanup();
    }
  }, 30_000);
});
