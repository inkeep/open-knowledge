import { setTimeout as wait } from 'node:timers/promises';
import { toBroadcasterKey } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import type { TestServer } from './test-harness';
import {
  agentUndoRequest,
  agentWriteMdRequest,
  agentWriteSession,
  createTestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function writeAs(
  agentIdSuffix: string,
  markdown: string,
  documentPath: string,
  srv: TestServer = server,
): Promise<string> {
  const written = await agentWriteMdRequest(srv, {
    markdown,
    position: 'append',
    documentPath,
    agentId: agentIdSuffix,
    agentName: `TestAgent-${agentIdSuffix}`,
  });
  if (!written.ok) throw new Error(`agent write failed: ${written.status}`);
  return agentWriteSession(written);
}

async function undoAs(documentPath: string, session: string, steps: number | 'all'): Promise<void> {
  const res = await agentUndoRequest(server, { documentPath, sessionId: session, steps });
  if (!res.ok) throw new Error(`agent undo failed: ${res.status}`);
}

describe('C11 — Agent undo isolation + CC1 signal', () => {
  test('AC-P4: last-scope undo on fileX pops exactly one StackItem; fileY stack untouched', async () => {
    const docX = `test-c11-p4-x-${crypto.randomUUID()}.md`;
    const docY = `test-c11-p4-y-${crypto.randomUUID()}.md`;
    const agentSuffix = `p4-${crypto.randomUUID().slice(0, 8)}`;
    const sessionManager = server.sessionManager;

    const session = await writeAs(agentSuffix, 'burst 1\n', docX);
    const connectionId = toBroadcasterKey(session);
    await wait(600);
    await writeAs(agentSuffix, 'burst 2\n', docX);
    await wait(600);
    expect(await writeAs(agentSuffix, 'burst Y\n', docY)).toBe(session);
    await wait(400);

    const sessX = await sessionManager.getSession(docX, connectionId);
    const sessY = await sessionManager.getSession(docY, connectionId);

    const stackXBefore = sessX.um.undoStack.length;
    const stackYBefore = sessY.um.undoStack.length;

    expect(stackXBefore).toBeGreaterThanOrEqual(2);
    expect(stackYBefore).toBeGreaterThanOrEqual(1);

    await undoAs(docX, session, 1);
    await wait(300);

    expect(sessX.um.undoStack.length).toBe(stackXBefore - 1);
    expect(sessY.um.undoStack.length).toBe(stackYBefore);

    await sessionManager.closeSession(docX, connectionId);
    await sessionManager.closeSession(docY, connectionId);
  });

  test('AC-P5: session/file-scope undo on fileX pops entire stack; fileX reverts; fileY preserved', async () => {
    const docX = `test-c11-p5-x-${crypto.randomUUID()}.md`;
    const docY = `test-c11-p5-y-${crypto.randomUUID()}.md`;
    const agentSuffix = `p5-${crypto.randomUUID().slice(0, 8)}`;
    const sessionManager = server.sessionManager;

    const session = await writeAs(agentSuffix, 'alpha\n', docX);
    const connectionId = toBroadcasterKey(session);
    await wait(600);
    await writeAs(agentSuffix, 'beta\n', docX);
    await wait(600);
    expect(await writeAs(agentSuffix, 'Y-content\n', docY)).toBe(session);
    await wait(400);

    const sessX = await sessionManager.getSession(docX, connectionId);
    const sessY = await sessionManager.getSession(docY, connectionId);
    const ytextX = sessX.dc.document.getText('source');
    const ytextY = sessY.dc.document.getText('source');

    const stackXBefore = sessX.um.undoStack.length;
    const stackYBefore = sessY.um.undoStack.length;

    expect(stackXBefore).toBeGreaterThanOrEqual(2);
    expect(stackYBefore).toBeGreaterThanOrEqual(1);

    await undoAs(docX, session, 'all');
    await wait(400);

    expect(sessX.um.undoStack.length).toBe(0);

    expect(ytextX.toString().trim()).toBe('');

    expect(sessY.um.undoStack.length).toBe(stackYBefore);
    expect(ytextY.toString()).toContain('Y-content');

    await sessionManager.closeSession(docX, connectionId);
    await sessionManager.closeSession(docY, connectionId);
  });

  test('AC-P6: session undo for A pops only A Items; B + human content survive', async () => {
    const docZ = `test-c11-p6-z-${crypto.randomUUID()}.md`;
    const agentA = `p6a-${crypto.randomUUID().slice(0, 8)}`;
    const agentB = `p6b-${crypto.randomUUID().slice(0, 8)}`;
    const sessionManager = server.sessionManager;

    const sessionA = await writeAs(agentA, 'A-unique-content\n', docZ);
    const connectionIdA = toBroadcasterKey(sessionA);
    await writeAs(agentB, 'B-unique-content\n', docZ);

    const sessA = await sessionManager.getSession(docZ, connectionIdA);
    const ytext = sessA.dc.document.getText('source');
    sessA.dc.document.transact(() => {
      ytext.insert(ytext.length, 'human-unique-content\n');
    });

    await wait(400);

    expect(ytext.toString()).toContain('A-unique-content');
    expect(ytext.toString()).toContain('B-unique-content');
    expect(ytext.toString()).toContain('human-unique-content');

    await undoAs(docZ, sessionA, 'all');
    await wait(400);

    const finalText = ytext.toString();

    expect(finalText).not.toContain('A-unique-content');
    expect(finalText).toContain('B-unique-content');
    expect(finalText).toContain('human-unique-content');

    await sessionManager.closeSession(docZ, connectionIdA);
  });

  test('CC1: agent write triggers signal("session-activity") on cc1Broadcaster', async () => {
    const ccServer = await createTestServer({});

    try {
      const broadcaster = ccServer.cc1Broadcaster;
      if (!broadcaster) throw new Error('cc1Broadcaster unexpectedly null');
      const spy = vi.spyOn(broadcaster, 'signal');

      const documentPath = `test-c11-cc1-${crypto.randomUUID()}.md`;
      const agentSuffix = `cc1-${crypto.randomUUID().slice(0, 8)}`;

      await writeAs(agentSuffix, '# CC1 test\n\ncontent\n', documentPath, ccServer);

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const called = spy.mock.calls.some((args) => args[0] === 'session-activity');
        if (called) break;
        await wait(100);
      }

      const sessionActivityCalls = spy.mock.calls.filter((args) => args[0] === 'session-activity');
      if (sessionActivityCalls.length === 0) {
        const channels = spy.mock.calls.map((args) => args[0]);
        throw new Error(
          `CC1 'session-activity' never fired within 20s. cc1Broadcaster.signal was called ${spy.mock.calls.length} time(s); channels seen: [${channels.join(', ') || 'none'}]. The persistence-debounce -> git-commit -> CC1-debounce chain likely stalled under load.`,
        );
      }
      expect(sessionActivityCalls.length).toBeGreaterThan(0);
    } finally {
      await ccServer.cleanup();
    }
  }, 30_000);
});
