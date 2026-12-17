import { AgentSessionManager, swapContributors } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import type { TestServer } from './test-harness';
import {
  agentUndoRequest,
  agentWriteMdRequest,
  agentWriteSession,
  createDocument,
  createTestServer,
  keepaliveOpened,
  openKeepalive,
  pollUntil,
  readAgentPresence,
} from './test-harness';

const GRACE_MS = 150;
const CLEANUP_BOUND_MS = 5_000;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ keepaliveGraceMs: GRACE_MS });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function openThenClose(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    ws.addEventListener('open', () => ws.close());
    ws.addEventListener('close', () => resolve());
    ws.addEventListener('error', () => resolve());
  });
}

async function presenceKeys(): Promise<Set<string>> {
  return new Set(Object.keys(await readAgentPresence(server)));
}

async function writeSession(documentPath: string, rawAgentId: string, markdown: string) {
  const written = await agentWriteMdRequest(server, {
    markdown,
    documentPath,
    position: 'append',
    agentId: rawAgentId,
    agentName: 'cleanup-agent',
  });
  expect(written.status, await written.clone().text()).toBe(200);
  const session = await agentWriteSession(written);
  let avatar: string | undefined;
  await pollUntil(
    async () => {
      const presence = await readAgentPresence(server);
      avatar = Object.entries(presence).find(([, entry]) => entry.currentDoc === documentPath)?.[0];
      return avatar !== undefined;
    },
    CLEANUP_BOUND_MS,
    20,
    'the writing agent in presence',
  );
  if (avatar === undefined) throw new Error(`no agent on ${documentPath}`);
  return { session, avatar };
}

async function awaitPresenceCleared(avatar: string, what: string): Promise<void> {
  await pollUntil(async () => !(await presenceKeys()).has(avatar), CLEANUP_BOUND_MS, 20, what);
}

async function undoStatus(documentPath: string, session: string): Promise<number> {
  return (await agentUndoRequest(server, { documentPath, sessionId: session })).status;
}

async function awaitGraceElapsed(barrierId: string): Promise<void> {
  const { avatar } = await writeSession(
    `barrier-${crypto.randomUUID()}.md`,
    barrierId,
    '# Barrier\n',
  );
  await openThenClose(openKeepalive(server.port, barrierId));
  await awaitPresenceCleared(avatar, 'the barrier keepalive grace cleanup');
}

describe('Keepalive-WS close cleanup (US-011)', () => {
  test('session removed after grace period on keepalive close', async () => {
    const documentPath = `test-cleanup-${crypto.randomUUID()}.md`;
    const rawAgentId = 'mcp-s1';
    const { session, avatar } = await writeSession(documentPath, rawAgentId, '# Cleanup Test\n');

    await openThenClose(openKeepalive(server.port, rawAgentId));

    await awaitPresenceCleared(avatar, 'the closed keepalive grace cleanup');
    expect(await undoStatus(documentPath, session)).toBe(404);
  });

  test('reconnect during grace period cancels cleanup', async () => {
    const documentPath = `test-reconnect-${crypto.randomUUID()}.md`;
    const rawAgentId = 'mcp-s2';
    const { session, avatar } = await writeSession(documentPath, rawAgentId, '# Reconnect Test\n');

    await openThenClose(openKeepalive(server.port, rawAgentId));
    const ws2 = openKeepalive(server.port, rawAgentId);
    await keepaliveOpened(ws2);

    await awaitGraceElapsed('mcp-s2-barrier');

    expect((await presenceKeys()).has(avatar)).toBe(true);
    expect(await undoStatus(documentPath, session)).toBe(200);

    ws2.close();
    await awaitPresenceCleared(avatar, 'the reconnected keepalive grace cleanup');
    expect(await undoStatus(documentPath, session)).toBe(404);
  });

  test('an AgentSessionManager closing 100 spawned sessions on one document holds no live session', async () => {
    const N = 100;
    const soakDoc = `nfr5-${crypto.randomUUID()}.md`;
    const manager = new AgentSessionManager(server.hocuspocus);
    await createDocument(server, soakDoc);

    for (let i = 0; i < N; i++) {
      await manager.getSession(soakDoc, `agent-soak-${i}`);
    }

    for (let i = 0; i < N; i++) {
      expect(manager.hasSession(soakDoc, `agent-soak-${i}`)).toBe(true);
    }

    await manager.closeAllForDoc(soakDoc);

    for (let i = 0; i < N; i++) {
      expect(manager.hasSession(soakDoc, `agent-soak-${i}`)).toBe(false);
    }
    expect(manager.liveSessionCount).toBe(0);

    swapContributors();
  }, 30_000);

  test("the server's agent session manager closing 100 spawned sessions on one document keeps none of them", async () => {
    const N = 100;
    const soakDoc = `nfr5-${crypto.randomUUID()}.md`;
    const manager = server.sessionManager;
    await createDocument(server, soakDoc);

    for (let i = 0; i < N; i++) {
      await manager.getSession(soakDoc, `agent-soak-${i}`);
    }

    for (let i = 0; i < N; i++) {
      expect(manager.hasSession(soakDoc, `agent-soak-${i}`)).toBe(true);
    }
    const liveWithSoak = manager.liveSessionCount;

    await manager.closeAllForDoc(soakDoc);

    for (let i = 0; i < N; i++) {
      expect(manager.hasSession(soakDoc, `agent-soak-${i}`)).toBe(false);
    }
    expect(manager.liveSessionCount).toBe(liveWithSoak - N);

    swapContributors();
  }, 30_000);

  test('keepalive close without connectionId is a no-op for session cleanup', async () => {
    const documentPath = `test-noop-${crypto.randomUUID()}.md`;
    const rawAgentId = 'mcp-s3';
    const { session, avatar } = await writeSession(documentPath, rawAgentId, '# Noop Test\n');

    await openThenClose(
      new WebSocket(`ws://127.0.0.1:${server.port}/collab/keepalive?pid=${process.pid}`),
    );

    await awaitGraceElapsed('mcp-s3-barrier');

    expect((await presenceKeys()).has(avatar)).toBe(true);
    expect(await undoStatus(documentPath, session)).toBe(200);
  });
});
