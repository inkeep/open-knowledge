import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { EffectValue } from '../../../../packages/server/src/activity-log.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createTestClient,
  createTestServer,
  type TestServer,
  testReset,
} from './test-harness.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 50, maxDebounce: 200 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function writeAsConnection(
  documentPath: string,
  markdown: string,
  connectionId: string,
): Promise<string> {
  const response = await agentWriteMdRequest(server, {
    markdown,
    documentPath,
    position: 'append',
    agentId: connectionId,
  });
  expect(response.ok).toBe(true);
  const { sessionId: session } = (await response.json()) as { sessionId: string };
  return `agent-${session}`;
}

describe('activity-log ring-buffer — agent-effects Y.Map', () => {
  test('agent write populates Y.Map("agent-effects") with correct key/value shape', async () => {
    const documentPath = `test-${randomUUID()}.md`;
    await testReset(server.port, documentPath);

    const client = await createTestClient(server.port, documentPath);
    try {
      const expectedSessionId = await writeAsConnection(
        documentPath,
        '# Hello World',
        randomUUID(),
      );

      const effectsMap = client.doc.getMap<EffectValue>('agent-effects');
      await expect
        .poll(() => [...effectsMap.keys()].some((k) => k.startsWith(`${expectedSessionId}:`)), {
          timeout: 5000,
        })
        .toBe(true);
      expect(effectsMap.size).toBeGreaterThanOrEqual(1);

      const entries = [...effectsMap.entries()] as [string, EffectValue][];
      const agentEntry = entries.find(([k]) => k.startsWith(`${expectedSessionId}:`));
      if (!agentEntry) throw new Error(`Expected entry for sessionId ${expectedSessionId}`);
      const [key, value] = agentEntry;
      expect(key).toMatch(new RegExp(`^${expectedSessionId}:[0-9a-f]{12}:\\d+$`));
      expect(value.sessionId).toBe(expectedSessionId);
      expect(Array.isArray(value.delta)).toBe(true);
      expect(typeof value.timestamp).toBe('number');
      expect(typeof value.agent_type).toBe('string');
      expect(typeof value.color_seed).toBe('string');
    } finally {
      await client.cleanup();
    }
  });

  test('ring-buffer caps at 50 entries across 60 consecutive writes', async () => {
    const documentPath = `test-${randomUUID()}.md`;
    await testReset(server.port, documentPath);

    const client = await createTestClient(server.port, documentPath);
    try {
      const effectsMap = client.doc.getMap<EffectValue>('agent-effects');
      for (let i = 0; i < 60; i++) {
        const agentId = `agent-${randomUUID()}`;
        const response = await agentWriteMdRequest(server, {
          markdown: `# Write ${i}`,
          documentPath,
          agentId,
          position: 'append',
        });
        const body = await response.text();
        expect(response.ok, `Write ${i}: ${response.status} ${body}`).toBe(true);
      }
      await expect
        .poll(
          () =>
            [...effectsMap.values()].some((effect) =>
              effect.delta.some(
                (op) => typeof op.insert === 'string' && op.insert.includes('# Write 59'),
              ),
            ),
          { timeout: 10_000 },
        )
        .toBe(true);

      expect(effectsMap.size).toBeLessThanOrEqual(50);
    } finally {
      await client.cleanup();
    }
  });

  test('parallel appends from one agent each record exactly one entry', async () => {
    const documentPath = `test-${randomUUID()}.md`;
    await testReset(server.port, documentPath);

    const client = await createTestClient(server.port, documentPath);
    try {
      const effectsMap = client.doc.getMap<EffectValue>('agent-effects');
      const beforeKeys = new Set(effectsMap.keys());
      const connectionId = randomUUID();
      const words = ['parallel-one', 'parallel-two', 'parallel-three'];
      const sessions = await Promise.all(
        words.map((word) => writeAsConnection(documentPath, ` ${word}`, connectionId)),
      );
      const added = () =>
        [...effectsMap.entries()]
          .filter(([key]) => !beforeKeys.has(key))
          .map(([, effect]) => effect);
      await expect.poll(() => added().length, { timeout: 10_000 }).toBe(words.length);
      await wait(400);

      expect(added()).toHaveLength(words.length);
      for (const [index, word] of words.entries()) {
        const matching = added().filter((effect) =>
          effect.delta.some((op) => typeof op.insert === 'string' && op.insert.includes(word)),
        );
        expect(matching).toHaveLength(1);
        expect(matching[0]?.sessionId).toBe(sessions[index]);
      }
    } finally {
      await client.cleanup();
    }
  });

  test('two sessions produce distinct entries keyed by session ID', async () => {
    const documentPath = `test-${randomUUID()}.md`;
    await testReset(server.port, documentPath);

    const client = await createTestClient(server.port, documentPath);
    try {
      const sessionA = await writeAsConnection(documentPath, '# Section A', randomUUID());
      const sessionB = await writeAsConnection(documentPath, '# Section B', randomUUID());

      const effectsMap = client.doc.getMap<EffectValue>('agent-effects');
      await expect
        .poll(
          () => {
            const sessions = [...effectsMap.values()].map((v) => v.sessionId);
            return sessions.includes(sessionA) && sessions.includes(sessionB);
          },
          { timeout: 5000 },
        )
        .toBe(true);
      const entries = [...effectsMap.entries()] as [string, EffectValue][];

      const entryA = entries.find(([, v]) => v.sessionId === sessionA);
      const entryB = entries.find(([, v]) => v.sessionId === sessionB);

      expect(entryA).toBeDefined();
      expect(entryB).toBeDefined();

      if (!entryA || !entryB) throw new Error('Expected both entries to be defined');
      const [keyA] = entryA;
      const [keyB] = entryB;
      expect(keyA).toMatch(new RegExp(`^${sessionA}:`));
      expect(keyB).toMatch(new RegExp(`^${sessionB}:`));
      expect(keyA).not.toBe(keyB);
    } finally {
      await client.cleanup();
    }
  });
});
