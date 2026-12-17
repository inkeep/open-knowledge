import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentUndoRequest,
  agentWriteMdRequest,
  agentWriteSession,
  awaitDocQuiescence,
  createTestClient,
  createTestServer,
  pollUntil,
  readTestDoc,
  type TestServer,
} from './test-harness.ts';

const INJECTED_MARKER = 'native-divergence-injected';

let server: TestServer | undefined;

afterEach(async () => {
  delete process.env.OK_TEST_STORE_DIVERGENCE;
  if (server) {
    await server.cleanup();
    server = undefined;
  }
});

async function writeMd(
  port: number,
  markdown: string,
  opts: { documentPath: string; position: 'append' | 'prepend' | 'replace' },
) {
  return agentWriteMdRequest(port, { markdown, ...opts });
}

const KEEP_BOTH_APPEND =
  'an outside edit before an agent append keeps both versions, and the append lands once';
const KEEP_BOTH_UNDO =
  "undo after an outside edit removes only the agent's edit and keeps the outside edit";

describe('store-time compare: an outside write between the pre-write merge and the store', () => {
  test(KEEP_BOTH_APPEND, async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { contentDir } = server;
    const documentPath = `keep-both-append-${randomUUID()}.md`;
    const seed = await writeMd(server.port, '# V1\n\nbody-v1\n', {
      documentPath,
      position: 'replace',
    });
    expect(seed.status).toBe(200);
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('body-v1'));

    writeFileSync(join(contentDir, documentPath), `# NATIVE\n\n${INJECTED_MARKER}\n`, 'utf-8');
    const appended = await writeMd(server.port, 'AGENT-APPEND-XYZ\n', {
      documentPath,
      position: 'append',
    });
    expect(appended.status).toBe(200);

    const both = (text: string) =>
      text.includes(INJECTED_MARKER) && text.split('AGENT-APPEND-XYZ').length - 1 === 1;
    await pollUntil(() => both(readTestDoc(contentDir, documentPath)), 10_000);
    const live = server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    expect(both(live)).toBe(true);
  });

  test(KEEP_BOTH_UNDO, async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { contentDir } = server;
    const documentPath = `keep-both-undo-${randomUUID()}.md`;
    const live = () =>
      server?.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    const seed = await agentWriteMdRequest(server, {
      documentPath,
      markdown: '# Base\n\nbase-body\n',
      position: 'replace',
      agentId: 'u1',
    });
    expect(seed.status).toBe(200);
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('base-body'));
    await new Promise((r) => setTimeout(r, 700));
    const appended = await agentWriteMdRequest(server, {
      documentPath,
      markdown: 'UNDO-ME-LINE\n',
      position: 'append',
      agentId: 'u1',
    });
    expect(appended.status).toBe(200);
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('UNDO-ME-LINE'));

    writeFileSync(
      join(contentDir, documentPath),
      `${readTestDoc(contentDir, documentPath)}\n${INJECTED_MARKER}\n`,
      'utf-8',
    );
    await pollUntil(() => live().includes(INJECTED_MARKER), 10_000);

    const undone = await agentUndoRequest(server, {
      documentPath,
      sessionId: await agentWriteSession(appended),
    });
    expect(undone.status, await undone.clone().text()).toBe(200);
    expect(await undone.json()).toMatchObject({ undone: true });
    expect(live()).toContain(INJECTED_MARKER);
    expect(live()).toContain('base-body');
    expect(live()).not.toContain('UNDO-ME-LINE');
    await pollUntil(() => {
      const disk = readTestDoc(contentDir, documentPath);
      return disk.includes(INJECTED_MARKER) && !disk.includes('UNDO-ME-LINE');
    }, 10_000);
  });

  const PERSON_STORE = 'a person store over the same outside write keeps the person edit';

  test(PERSON_STORE, async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { port, contentDir } = server;
    const documentPath = `l3-gate-human-${randomUUID()}.md`;

    const seed = await writeMd(port, '# V1\n\nseed-body\n', { documentPath, position: 'replace' });
    expect(seed.status).toBe(200);
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('seed-body'));

    const client = await createTestClient(port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('seed-body'), 5000);

      writeFileSync(
        join(contentDir, documentPath),
        `${readTestDoc(contentDir, documentPath)}\n${INJECTED_MARKER}\n`,
        'utf-8',
      );
      await pollUntil(() => client.ytext.toString().includes(INJECTED_MARKER), 10_000);

      const HUMAN_MARK = 'HUMAN-EDIT-NOT-REVERTED';
      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, `\n${HUMAN_MARK}\n`);
      });
      await awaitDocQuiescence(client.doc, { timeoutMs: 3000 });

      await pollUntil(() => readTestDoc(contentDir, documentPath).includes(HUMAN_MARK), 8000);
      expect(readTestDoc(contentDir, documentPath)).toContain(INJECTED_MARKER);
      expect(client.ytext.toString()).toContain(HUMAN_MARK);
    } finally {
      await client.cleanup();
    }
  });
});
