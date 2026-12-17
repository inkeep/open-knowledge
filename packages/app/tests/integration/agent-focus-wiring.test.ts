import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  agentWriteMdSession,
  awaitBacklinkIndexed,
  awaitFileWatcherIndexed,
  createTestServer,
  pollUntil,
  readAgentPresence,
  type TestServer,
} from './test-harness';

async function seedDoc(contentDir: string, documentPath: string, body: string): Promise<void> {
  const filePath = join(contentDir, documentPath);
  mkdirSync(dirname(filePath), { recursive: true });
  await wait(100);
  writeFileSync(filePath, body, 'utf-8');
}

async function avatarOn(documentPath: string): Promise<string> {
  let key: string | undefined;
  await pollUntil(
    async () => {
      const presence = await readAgentPresence(server);
      key = Object.entries(presence).find(([, entry]) => entry.currentDoc === documentPath)?.[0];
      return key !== undefined;
    },
    5_000,
    20,
    `an agent on ${documentPath}`,
  );
  if (key === undefined) throw new Error(`no agent on ${documentPath}`);
  return key;
}

async function presenceOn(key: string, documentPath: string) {
  let found: Awaited<ReturnType<typeof readAgentPresence>>[string] | undefined;
  await pollUntil(
    async () => {
      found = (await readAgentPresence(server))[key];
      return found?.currentDoc === documentPath;
    },
    5_000,
    20,
    `presence for ${key} on ${documentPath}`,
  );
  if (found === undefined) throw new Error(`presence for ${key} vanished`);
  return found;
}

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('agent-focus wiring — L1 integration', () => {
  test('successive writes advance ts — latest-wins ready', async () => {
    const docA = `focus-a-${crypto.randomUUID().slice(0, 8)}.md`;
    const docB = `focus-b-${crypto.randomUUID().slice(0, 8)}.md`;
    const agentId = `latest-${crypto.randomUUID().slice(0, 8)}`;

    await agentWriteMdSession(server, '# a', { documentPath: docA, agentId, position: 'replace' });
    const keyA = await avatarOn(docA);
    const seenA = Date.parse((await presenceOn(keyA, docA)).lastSeenAt);

    await wait(20);
    await agentWriteMdSession(server, '# b', { documentPath: docB, agentId, position: 'replace' });
    const keyB = await avatarOn(docB);
    expect(keyB).toBe(keyA);
    const entryB = await presenceOn(keyB, docB);

    expect(entryB.currentDoc).toBe(docB);
    expect(Date.parse(entryB.lastSeenAt)).toBeGreaterThan(seenA);
  });
});

describe('orphan-hint response shape — L1 integration (US-003)', () => {
  async function postWrite(
    documentPath: string,
    body: string,
  ): Promise<{
    appliedAt: string;
    hints: Array<{ kind: string; candidates: Array<{ path: string }>; message: string }>;
  }> {
    const res = await agentWriteMdRequest(server.port, {
      markdown: body,
      position: 'replace',
      documentPath,
    });
    return res.json() as Promise<{
      appliedAt: string;
      hints: Array<{ kind: string; candidates: Array<{ path: string }>; message: string }>;
    }>;
  }

  const ORPHAN_HINT_TEST_TIMEOUT_MS = 45_000;

  test(
    'orphan doc in folder with a hub gets a hint',
    async () => {
      const folder = `orph-${crypto.randomUUID().slice(0, 8)}`;
      await seedDoc(server.contentDir, `${folder}/README.md`, '# README\n\nHub of the folder.\n');
      await awaitFileWatcherIndexed(server, `${folder}/README.md`);

      const orphanName = `${folder}/orphan.md`;
      const body = await postWrite(orphanName, '# Orphan body without any wiki-links');
      expect(body.appliedAt).toBeDefined();
      expect(body.hints).toHaveLength(1);
      expect(body.hints[0].kind).toBe('orphan');
      expect(body.hints[0].candidates.map((candidate) => candidate.path)).toContain(
        `${folder}/README.md`,
      );
      expect(body.hints[0].message).toContain('[[');
    },
    ORPHAN_HINT_TEST_TIMEOUT_MS,
  );

  test(
    'doc with an existing backlink gets no hint',
    async () => {
      const folder = `bl-${crypto.randomUUID().slice(0, 8)}`;
      const target = `${folder}/linked.md`;
      await seedDoc(server.contentDir, `${folder}/README.md`, `# README\n\nSee [[${target}]].\n`);
      await seedDoc(server.contentDir, target, '# Linked\n\nBody.\n');
      await awaitBacklinkIndexed(server, target, `${folder}/README.md`);

      const body = await postWrite(target, '# Linked body v2');
      expect(body.appliedAt).toBeDefined();
      expect(body.hints).toEqual([]);
    },
    ORPHAN_HINT_TEST_TIMEOUT_MS,
  );

  test('orphan in folder without a hub gets no hint', async () => {
    const folder = `nohub-${crypto.randomUUID().slice(0, 8)}`;
    const orphanName = `${folder}/solo.md`;
    const body = await postWrite(orphanName, '# Solo body');
    expect(body.appliedAt).toBeDefined();
    expect(body.hints).toEqual([]);
  });
});
