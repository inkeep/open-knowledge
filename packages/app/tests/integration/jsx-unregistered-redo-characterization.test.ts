import { setTimeout as wait } from 'node:timers/promises';
import { normalizeBridge } from '@inkeep/openknowledge-core';
import { toBroadcasterKey } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentUndo,
  agentWriteMdSession,
  assertBridgeInvariant,
  createTestServer,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const SEED = [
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
  '</Steps>',
  '',
].join('\n');

const STEP_MARKERS = ['STEP-ONE-BODY', 'STEP-TWO-BODY'];

describe('redo at the bridge rung on an unregistered-component doc', () => {
  test('after a real agent-undo the redo stack is empty and redo does not restore the edit', async () => {
    const documentPath = `redo-jsx-${crypto.randomUUID()}.md`;
    const agentSuffix = `redo-${crypto.randomUUID().slice(0, 8)}`;
    const sm = server.sessionManager;
    const session = await agentWriteMdSession(server, SEED, {
      documentPath,
      agentId: agentSuffix,
      agentName: `A-${agentSuffix}`,
      position: 'replace',
    });
    const sessionKey = toBroadcasterKey(session);
    try {
      await wait(600);

      const sess = await sm.getSession(documentPath, sessionKey);
      const ytext = sess.dc.document.getText('source');
      const preEdit = ytext.toString();
      for (const m of STEP_MARKERS) expect(preEdit).toContain(m);

      expect(
        await agentWriteMdSession(server, '\n\nREDO-CHAR-EDIT paragraph.\n', {
          documentPath,
          agentId: agentSuffix,
          agentName: `A-${agentSuffix}`,
          position: 'append',
        }),
      ).toBe(session);
      await wait(600);
      expect(ytext.toString()).toContain('REDO-CHAR-EDIT');

      await agentUndo(server, { documentPath, sessionId: session });
      await wait(400);
      const afterUndo = ytext.toString();
      expect(afterUndo).not.toContain('REDO-CHAR-EDIT');
      expect(normalizeBridge(afterUndo)).toBe(normalizeBridge(preEdit));

      expect(sess.um.redoStack.length).toBe(0);
      expect(sess.um.undoStack.length).toBeGreaterThan(0);

      sess.dc.document.transact(() => {
        sess.um.redo();
      }, sess.undoOrigin);
      await wait(200);
      const afterRedoAttempt = ytext.toString();
      expect(afterRedoAttempt).not.toContain('REDO-CHAR-EDIT');
      expect(normalizeBridge(afterRedoAttempt)).toBe(normalizeBridge(preEdit));
      assertBridgeInvariant(ytext, sess.dc.document.getXmlFragment('default'));
    } finally {
      await sm.closeSession(documentPath, sessionKey).catch(() => {});
    }
  }, 30_000);
});
