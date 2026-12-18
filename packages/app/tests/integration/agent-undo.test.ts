import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import type { TestServer } from './test-harness';
import {
  agentUndoRequest,
  agentWriteMdSession,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createDocument,
  createTestClient,
  createTestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function agentWriteAs(agentId: string, markdown: string, documentPath: string): Promise<string> {
  return agentWriteMdSession(server, markdown, {
    documentPath,
    agentId,
    agentName: `TestAgent-${agentId}`,
  });
}

function agentUndoFor(
  documentPath: string,
  session: string,
  steps: number | 'all' = 1,
): Promise<Response> {
  return agentUndoRequest(server, { documentPath, sessionId: session, steps });
}

describe('Agent undo — V0-14 per-session', () => {
  test('multi-client: Claude-2 undo reverts section B without affecting Claude-1 section A', async () => {
    const documentPath = `test-undo-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);

    try {
      const s1Session = await agentWriteAs(
        's1',
        '## Section A\n\nclaude-1 content\n',
        documentPath,
      );
      const s2Session = await agentWriteAs(
        's2',
        '## Section B\n\nclaude-2 content\n',
        documentPath,
      );
      expect(s2Session).not.toBe(s1Session);

      await awaitConvergedServerText(server, client);

      expect(client.ytext.toString()).toContain('Section A');
      expect(client.ytext.toString()).toContain('claude-1 content');
      expect(client.ytext.toString()).toContain('Section B');
      expect(client.ytext.toString()).toContain('claude-2 content');

      const undoRes = await agentUndoFor(documentPath, s2Session, 1);
      expect(undoRes.ok).toBe(true);

      await awaitConvergedServerText(server, client);

      const finalText = client.ytext.toString();

      expect(finalText).toContain('Section A');
      expect(finalText).toContain('claude-1 content');

      expect(finalText).not.toContain('claude-2 content');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('undo returns 404 no-active-session when the session never edited the document', async () => {
    const documentPath = `test-undo-404-${crypto.randomUUID()}.md`;
    await agentWriteAs('other', '# content\n', documentPath);
    const res = await agentUndoFor(documentPath, 'agent-nonexistent', 1);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: 'NO_ACTIVE_SESSION',
      message: 'This session has no live edit history on this document.',
    });
  });

  test("steps 'all' drains the entire UM stack across multiple writes", async () => {
    const documentPath = `test-undo-session-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);

    try {
      const sessions = [await agentWriteAs('drain', '## Frame 1\n\nfirst\n', documentPath)];
      await wait(700);
      sessions.push(await agentWriteAs('drain', '## Frame 2\n\nsecond\n', documentPath));
      await wait(700);
      sessions.push(await agentWriteAs('drain', '## Frame 3\n\nthird\n', documentPath));
      await awaitConvergedServerText(server, client);
      const [session] = sessions;
      expect(sessions).toEqual([session, session, session]);

      const before = client.ytext.toString();
      expect(before).toContain('first');
      expect(before).toContain('second');
      expect(before).toContain('third');

      const res = await agentUndoFor(documentPath, session, 'all');
      expect(res.ok).toBe(true);
      expect(await res.json()).toMatchObject({ undone: true, undoneSteps: 3 });

      await awaitConvergedServerText(server, client);

      const after = client.ytext.toString();
      expect(after).not.toContain('first');
      expect(after).not.toContain('second');
      expect(after).not.toContain('third');

      const res2 = await agentUndoFor(documentPath, session, 'all');
      expect(res2.ok).toBe(true);
      expect(await res2.json()).toMatchObject({ undone: false, undoneSteps: 0 });

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('undo is a no-op when UM stack is empty', async () => {
    const documentPath = `test-undo-empty-${crypto.randomUUID()}.md`;
    const session = await agentWriteAs('snoop', '# content\n', documentPath);

    const res1 = await agentUndoFor(documentPath, session, 1);
    expect(res1.ok).toBe(true);
    expect(((await res1.json()) as { undone?: boolean }).undone).toBe(true);

    const res2 = await agentUndoFor(documentPath, session, 1);
    expect(res2.ok).toBe(true);
    expect(((await res2.json()) as { undone?: boolean }).undone).toBe(false);
  });

  test('session.undoOrigin is a real PairedWriteOrigin (observer short-circuit)', async () => {
    const documentPath = `test-undo-origin-${crypto.randomUUID()}.md`;
    await createDocument(server, documentPath, '');
    const sessionManager = server.sessionManager;
    const session = await sessionManager.getSession(documentPath, 'undo-origin-test', {
      clientName: 'claude-code',
    });

    try {
      expect(session.undoOrigin).toBeDefined();
      expect(session.undoOrigin.source).toBe('local');

      const ctx = (session.undoOrigin as { context?: Record<string, unknown> }).context;
      expect(ctx).toBeDefined();
      expect(ctx?.origin).toBe('agent-undo');
      expect(ctx?.paired).toBe(true);
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(Object.isFrozen(session.undoOrigin)).toBe(true);

      expect(session.undoOrigin).not.toBe(session.origin);
    } finally {
      await sessionManager.closeAllForAgent('undo-origin-test');
    }
  });
});
