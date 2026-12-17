import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentPatchRequest,
  agentWriteMd,
  agentWriteMdRequest,
  createdPath,
  createInspectableServer,
  createPageRequest,
  fetchDocumentContent,
  frontmatterPatchRequest,
  type InspectableServer,
  pollUntil,
} from './test-harness';

const TEST_TIMEOUT_MS = 60_000;
const HTTP_AGENT_ID = 'http-persistence';

async function createPage(port: number, path: string): Promise<string> {
  const res = await createPageRequest(port, { path });
  if (!res.ok) throw new Error(`create-page ${path} failed: ${res.status} ${await res.text()}`);
  return createdPath(res);
}

async function docRowCount(server: InspectableServer, documentPath: string): Promise<number> {
  const { rows } = await server.localBrain.project.db.query<{ n: number }>(
    'SELECT count(*) AS n FROM docs WHERE name = $1',
    [documentPath],
  );
  return Number(rows[0]?.n ?? 0);
}

function tempDirs(): { contentDir: string; cleanup: () => void } {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-harness-local-')));
  return { contentDir, cleanup: () => rmSync(contentDir, { recursive: true, force: true }) };
}

describe('createInspectableServer local-brain mode', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  test(
    'boots the Desktop local-brain composition and reopens the folder across a restart',
    async () => {
      const { contentDir, cleanup } = tempDirs();
      cleanups.push(cleanup);
      let server = await createInspectableServer({ contentDir, keepContentDir: true });
      cleanups.push(() => server.shutdown());

      const documentPath = await createPage(server.port, `probe-${randomUUID()}.md`);
      const file = join(contentDir, documentPath);
      expect(existsSync(file)).toBe(true);
      expect(await docRowCount(server, documentPath)).toBe(1);
      const marker = `marker-${randomUUID()}`;
      await agentWriteMd(server.port, `# Probe\n\n${marker}\n`, {
        documentPath,
        position: 'replace',
        agentId: 'harness-self-test',
      });
      await pollUntil(() => readFileSync(file, 'utf8').includes(marker), 15_000, 50);

      server = await server.gracefulRestartOnSamePort();
      expect(await docRowCount(server, documentPath)).toBe(1);
      const read = await fetchDocumentContent(server.port, documentPath);
      expect(read.status).toBe(200);
      expect(((await read.json()) as { content: string }).content).toContain(marker);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    [
      'agent-write-md',
      (port: number, documentPath: string) =>
        agentWriteMdRequest(port, {
          markdown: '# Saved\n\nmarker\n',
          position: 'replace',
          documentPath,
          agentId: HTTP_AGENT_ID,
        }),
      '# Saved\n\nmarker\n',
    ],
    [
      'agent-patch',
      (port: number, documentPath: string) =>
        agentPatchRequest(port, {
          documentPath,
          find: 'seed',
          replace: 'marker',
          agentId: HTTP_AGENT_ID,
        }),
      '# Seed\n\nmarker\n',
    ],
    [
      'frontmatter-patch',
      (port: number, documentPath: string) =>
        frontmatterPatchRequest(
          port,
          documentPath,
          { set: { title: 'marker' } },
          { agentId: HTTP_AGENT_ID },
        ),
      'title: marker',
    ],
  ] as const)(
    '%s persists HTTP edits before returning success',
    async (_edit, edit, expected) => {
      const { contentDir, cleanup } = tempDirs();
      cleanups.push(cleanup);
      let server = await createInspectableServer({ contentDir, keepContentDir: true });
      cleanups.push(() => server.shutdown());
      const documentPath = await createPage(server.port, `http-${randomUUID()}.md`);
      const seed = await agentWriteMdRequest(server.port, {
        markdown: '# Seed\n\nseed\n',
        position: 'replace',
        documentPath,
        agentId: HTTP_AGENT_ID,
      });
      expect(seed.status, await seed.text()).toBe(200);
      const { db } = server.localBrain.project;
      const count = async () =>
        Number(
          (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_updates')).rows[0]?.n ?? 0,
        );
      const before = await count();
      const response = await edit(server.port, documentPath);
      expect(response.status, await response.text()).toBe(200);
      expect(await count()).toBeGreaterThan(before);
      const stored =
        await server.localBrain.storage.collaborationPersistence.readStoredHead(documentPath);
      expect(stored?.ok).toBe(true);
      if (stored?.ok) expect(stored.content).toContain(expected);
      server = await server.gracefulRestartOnSamePort();
      const read = await fetchDocumentContent(server.port, documentPath);
      expect(read.status).toBe(200);
      expect(((await read.json()) as { content: string }).content).toContain(expected);
    },
    TEST_TIMEOUT_MS,
  );
});
