import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  mdManager,
  pollUntil,
  schema,
  serializeFragment,
  type TestClient,
  type TestServer,
  testReset,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function applyMarkdownToFragment(client: TestClient, md: string): void {
  const parsed = mdManager.parse(md);
  const pmNode = schema.nodeFromJSON(parsed);
  client.doc.transact(() => {
    const meta = { mapping: new Map(), isOMark: new Map() };
    updateYFragment(client.doc, client.fragment, pmNode, meta);
  });
}

describe('Bridge convergence regression', () => {
  test('P0: user XmlFragment edit + agent write — both preserved (Bug-A fix)', async () => {
    const documentPath = `test-p0-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);

    try {
      applyMarkdownToFragment(client, 'user line one edited by user\n');

      await agentWriteMd(server.port, 'agent line X\n', {
        documentPath,
        position: 'append',
      });

      await awaitConvergedServerText(server, client);

      const finalYtext = client.ytext.toString();
      expect(finalYtext).toContain('edited by user');
      expect(finalYtext).toContain('agent line X');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('P0-stress: rapid interleaved user + agent writes — bridge invariant holds (Bug-A stress)', async () => {
    const documentPath = `test-p0-stress-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);

    try {
      const rounds = 10;
      for (let i = 0; i < rounds; i++) {
        applyMarkdownToFragment(client, `round ${i}: user text ${i}\n`);
        await agentWriteMd(server.port, `round ${i}: agent-${i}\n`, {
          documentPath,
          position: 'append',
        });
      }

      await awaitConvergedServerText(server, client);

      const finalYtext = client.ytext.toString();

      expect(finalYtext).toContain('agent-9');

      expect(finalYtext).toContain('user text 9');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('P1: user XmlFragment edit + file-watcher disk update — bridge invariant holds', async () => {
    await testReset(server.port);
    await wait(200);
    const client = await createTestClient(server.port, 'test-doc.md');

    try {
      applyMarkdownToFragment(client, 'user typed this\n');

      const filePath = join(server.contentDir, 'test-doc.md');
      writeFileSync(filePath, 'file-watcher overwrote this\n', 'utf-8');

      await wait(2000);

      expect(() => assertBridgeInvariant(client.ytext, client.fragment)).not.toThrow();
    } finally {
      await client.cleanup();
    }
  });

  test('CONTROL: peer+peer XmlFragment edits — XmlFragments converge, agent write reconciles Y.Text', async () => {
    const documentPath = `test-ctrl-${crypto.randomUUID()}.md`;
    const clientA = await createTestClient(server.port, documentPath);
    const clientB = await createTestClient(server.port, documentPath);

    try {
      await agentWriteMd(server.port, 'shared baseline\n', {
        documentPath,
        position: 'replace',
      });
      await pollUntil(
        () =>
          clientA.ytext.toString().includes('shared baseline') &&
          clientB.ytext.toString().includes('shared baseline'),
        5000,
      );

      applyMarkdownToFragment(clientA, 'shared baseline AAA from A\n');
      applyMarkdownToFragment(clientB, 'shared baseline BBB from B\n');

      await pollUntil(
        () =>
          serializeFragment(clientA.fragment).includes('BBB from B') &&
          serializeFragment(clientB.fragment).includes('AAA from A'),
        5000,
        50,
        'both peers to receive the other edit',
      );

      const aMd = serializeFragment(clientA.fragment);
      const bMd = serializeFragment(clientB.fragment);
      expect(aMd).toContain('AAA from A');
      expect(aMd).toContain('BBB from B');
      expect(bMd).toContain('AAA from A');
      expect(bMd).toContain('BBB from B');

      await agentWriteMd(server.port, 'reconcile marker\n', { documentPath, position: 'append' });
      expect(await awaitConvergedServerText(server, clientA)).toContain('reconcile marker');
      expect(await awaitConvergedServerText(server, clientB)).toContain('reconcile marker');

      assertBridgeInvariant(clientA.ytext, clientA.fragment);
      assertBridgeInvariant(clientB.ytext, clientB.fragment);
    } finally {
      await clientA.cleanup();
      await clientB.cleanup();
    }
  });
});
