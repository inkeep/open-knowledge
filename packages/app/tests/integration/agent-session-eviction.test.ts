import { randomUUID } from 'node:crypto';
import {
  AgentSessionManager,
  applyAgentMarkdownWrite,
  localDocExtensions,
} from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import type { TestServer } from './test-harness';
import { createDocument, createTestServer, readTestDoc } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('agent-session LRU eviction (real Hocuspocus + persistence)', () => {
  test('evicted session state is persisted: write, evict under pressure, re-read intact', async () => {
    const manager = new AgentSessionManager(server.hocuspocus, {
      maxSessions: 2,
      minEvictableIdleMs: 0,
    });

    const docName = `evict-persist-${randomUUID()}`;
    const content = '# Evicted Doc\n\nBytes written before eviction.\n';

    await createDocument(server, `${docName}.md`);
    const session = await manager.getSession(docName, 'agent-evict-int');
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(localDocExtensions, session.dc.document, content, 'replace');
    }, session.origin);

    for (const fill of [`evict-fill-a-${randomUUID()}`, `evict-fill-b-${randomUUID()}`]) {
      await createDocument(server, `${fill}.md`);
      await manager.getSession(fill, 'agent-evict-int');
    }

    expect(manager.hasSession(docName, 'agent-evict-int')).toBe(false);
    expect(manager.evictionCount).toBeGreaterThanOrEqual(1);

    await server.settleLocalFiles();
    expect(readTestDoc(server.contentDir, docName)).toBe(content);

    const fresh = await manager.getSession(docName, 'agent-evict-int');
    expect(fresh.dc.document.getText('source').toString()).toBe(content);
    expect(fresh.um.undoStack.length).toBe(0);
    expect(fresh.origin.context.session_id).toBe(session.origin.context.session_id);

    await manager.closeAll();
  });
});
