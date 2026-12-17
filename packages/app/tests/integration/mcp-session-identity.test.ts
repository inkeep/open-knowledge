import { randomUUID } from 'node:crypto';
import { toBroadcasterKey } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { EffectValue } from '../../../../packages/server/src/activity-log.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdSession,
  createTestClient,
  createTestServer,
  pollUntil,
  readAgentPresence,
  type TestServer,
} from './test-harness.ts';

const CLIENT_NAME = 'Claude';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 50, maxDebounce: 200 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

test('two simultaneous Claude connections land with identical displayName but distinct connectionIds', async () => {
  const documentPath = `agent-id-${randomUUID().slice(0, 8)}.md`;
  const client = await createTestClient(server.port, documentPath);
  try {
    const sessionA = await agentWriteMdSession(server, '# Session A\n', {
      documentPath,
      agentId: `claude-a-${randomUUID().slice(0, 8)}`,
      agentName: CLIENT_NAME,
      position: 'replace',
    });
    const sessionB = await agentWriteMdSession(server, '\n# Session B\n', {
      documentPath,
      agentId: `claude-b-${randomUUID().slice(0, 8)}`,
      agentName: CLIENT_NAME,
      position: 'append',
    });
    expect(sessionA).not.toBe(sessionB);

    const effectsMap = client.doc.getMap<EffectValue>('agent-effects');
    const effectSessions = () => new Set([...effectsMap.values()].map((value) => value.sessionId));
    await pollUntil(() => effectSessions().size >= 2, 5000, 20, 'both sessions in agent-effects');
    const sessionIds = effectSessions();
    expect(sessionIds.size).toBe(2);
    for (const sid of sessionIds) expect(sid.startsWith('agent-')).toBe(true);

    const presenceMap = await readAgentPresence(server);
    const claudeKeys = Object.entries(presenceMap)
      .filter(([, entry]) => entry.displayName === CLIENT_NAME)
      .map(([key]) => key);
    expect(claudeKeys.length).toBe(2);
    expect(new Set(claudeKeys).size).toBe(2);

    for (const key of claudeKeys) expect(key).toMatch(/^agent-writer-/);

    for (const sid of sessionIds) expect(toBroadcasterKey(sid)).toBe(sid);
  } finally {
    await client.cleanup();
  }
});
