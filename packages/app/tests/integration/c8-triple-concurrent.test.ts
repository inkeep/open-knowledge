import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestClients,
  createTestServer,
  pollUntil,
  readTestDoc,
  serializeFragment,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function appendParagraph(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const ytext = new Y.XmlText();
  ytext.applyDelta([{ insert: text }]);
  paragraph.insert(0, [ytext]);
  client.fragment.push([paragraph]);
}

async function assertConverged(clients: TestClient[], markers: string[]): Promise<void> {
  for (const marker of markers) {
    for (let i = 0; i < clients.length; i++) {
      await pollUntil(
        () =>
          clients[i].ytext.toString().includes(marker) &&
          serializeFragment(clients[i].fragment).includes(marker),
        8000,
      );
    }
  }

  for (const c of clients) await awaitConvergedServerText(server, c);

  for (const c of clients) {
    assertBridgeInvariant(c.ytext, c.fragment);
  }

  const ytexts = clients.map((c) => c.ytext.toString());
  for (let i = 1; i < ytexts.length; i++) {
    expect(ytexts[i]).toBe(ytexts[0]);
  }
}

describe('C8: triple concurrent write surfaces', () => {
  test('file-watcher + agent + WYSIWYG — all three contributions preserved', async () => {
    const documentPath = `c8-triple-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, '# C8 Triple Test\n\nSeed content.\n', 'utf-8');

    await server.settleLocalFiles();

    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await pollUntil(() => client.ytext.toString().includes('Seed content'), 5000);
      await awaitConvergedServerText(server, client);

      appendParagraph(client, 'C8-HUMAN-WYSIWYG-CONTENT');

      await agentWriteMd(server.port, '\n\nC8-AGENT-API-CONTENT\n', {
        documentPath,
        position: 'append',
      });

      await pollUntil(
        () =>
          client.ytext.toString().includes('C8-HUMAN-WYSIWYG-CONTENT') &&
          client.ytext.toString().includes('C8-AGENT-API-CONTENT'),
        5000,
      );
      await awaitConvergedServerText(server, client);
      await server.settleLocalFiles();

      const currentDisk = readTestDoc(server.contentDir, documentPath);
      writeFileSync(filePath, `${currentDisk}\nC8-FILE-WATCHER-CONTENT\n`, 'utf-8');

      await pollUntil(() => client.ytext.toString().includes('C8-FILE-WATCHER-CONTENT'), 8000);

      await assertConverged(
        [client],
        [
          'C8 Triple Test',
          'Seed content',
          'C8-HUMAN-WYSIWYG-CONTENT',
          'C8-AGENT-API-CONTENT',
          'C8-FILE-WATCHER-CONTENT',
        ],
      );

      const text = client.ytext.toString();
      expect(text.split('Seed content').length - 1).toBe(1);
    } finally {
      await client.cleanup();
    }
  });

  test('file-watcher + agent + WYSIWYG with two clients — convergence across all', async () => {
    const documentPath = `c8-multi-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, '# C8 Multi-Client\n\nBase.\n', 'utf-8');
    await server.settleLocalFiles();

    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      for (const c of clients) {
        await pollUntil(() => c.ytext.toString().includes('Base'), 5000);
      }
      for (const c of clients) await awaitConvergedServerText(server, c);

      appendParagraph(clients[0], 'C8-MULTI-WYSIWYG-FROM-A');

      await agentWriteMd(server.port, '\n\nC8-MULTI-AGENT-WRITE\n', {
        documentPath,
        position: 'append',
      });

      await pollUntil(
        () =>
          clients[0].ytext.toString().includes('C8-MULTI-AGENT-WRITE') &&
          clients[1].ytext.toString().includes('C8-MULTI-WYSIWYG-FROM-A'),
        5000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);
      await server.settleLocalFiles();

      const currentDisk = readTestDoc(server.contentDir, documentPath);
      writeFileSync(filePath, `${currentDisk}\nC8-MULTI-FILE-WATCHER\n`, 'utf-8');

      await assertConverged(clients, [
        'C8 Multi-Client',
        'C8-MULTI-WYSIWYG-FROM-A',
        'C8-MULTI-AGENT-WRITE',
        'C8-MULTI-FILE-WATCHER',
      ]);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('agent write then file-watcher overwrite — file-watcher content wins reconciliation', async () => {
    const documentPath = `c8-overwrite-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, '# C8 Overwrite\n\nOriginal.\n', 'utf-8');
    await server.settleLocalFiles();

    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await pollUntil(() => client.ytext.toString().includes('Original'), 5000);
      await awaitConvergedServerText(server, client);

      await agentWriteMd(server.port, '\n\nC8-AGENT-BEFORE-OVERWRITE\n', {
        documentPath,
        position: 'append',
      });
      await pollUntil(() => client.ytext.toString().includes('C8-AGENT-BEFORE-OVERWRITE'), 5000);
      await awaitConvergedServerText(server, client);
      await server.settleLocalFiles();

      const currentDisk = readTestDoc(server.contentDir, documentPath);
      writeFileSync(filePath, `${currentDisk}\nC8-FILE-WATCHER-AFTER-AGENT\n`, 'utf-8');

      await pollUntil(() => client.ytext.toString().includes('C8-FILE-WATCHER-AFTER-AGENT'), 8000);
      await awaitConvergedServerText(server, client);

      assertBridgeInvariant(client.ytext, client.fragment);

      const text = client.ytext.toString();
      expect(text).toContain('C8-AGENT-BEFORE-OVERWRITE');
      expect(text).toContain('C8-FILE-WATCHER-AFTER-AGENT');
    } finally {
      await client.cleanup();
    }
  });

  test('WYSIWYG edit then file-watcher change — WYSIWYG content preserved through reconciliation', async () => {
    const documentPath = `c8-wysiwyg-file-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, '# C8 WYSIWYG File\n\nSeed.\n', 'utf-8');
    await server.settleLocalFiles();

    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await pollUntil(() => client.ytext.toString().includes('Seed'), 5000);
      await awaitConvergedServerText(server, client);

      appendParagraph(client, 'C8-WYSIWYG-BEFORE-FILE');

      await pollUntil(() => client.ytext.toString().includes('C8-WYSIWYG-BEFORE-FILE'), 5000);
      await awaitConvergedServerText(server, client);
      await server.settleLocalFiles();

      const currentDisk = readTestDoc(server.contentDir, documentPath);
      writeFileSync(filePath, `${currentDisk}\nC8-FILE-AFTER-WYSIWYG\n`, 'utf-8');

      await pollUntil(() => client.ytext.toString().includes('C8-FILE-AFTER-WYSIWYG'), 8000);
      await awaitConvergedServerText(server, client);

      assertBridgeInvariant(client.ytext, client.fragment);

      const text = client.ytext.toString();
      expect(text).toContain('C8-WYSIWYG-BEFORE-FILE');
      expect(text).toContain('C8-FILE-AFTER-WYSIWYG');
    } finally {
      await client.cleanup();
    }
  });
});
