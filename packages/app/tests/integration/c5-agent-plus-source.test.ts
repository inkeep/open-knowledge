import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestClients,
  createTestServer,
  pollUntil,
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

async function assertConverged(clients: TestClient[], markers: string[]): Promise<void> {
  for (const marker of markers) {
    for (let i = 0; i < clients.length; i++) {
      await pollUntil(
        () =>
          clients[i].ytext.toString().includes(marker) &&
          serializeFragment(clients[i].fragment).includes(marker),
        5000,
      );
    }
  }

  for (const c of clients) await awaitConvergedServerText(server, c);

  for (const c of clients) {
    for (const marker of markers) {
      expect(c.ytext.toString()).toContain(marker);
      expect(serializeFragment(c.fragment)).toContain(marker);
    }
    assertBridgeInvariant(c.ytext, c.fragment);
  }

  const ytexts = clients.map((c) => c.ytext.toString());
  for (let i = 1; i < ytexts.length; i++) {
    expect(ytexts[i]).toBe(ytexts[0]);
  }
}

describe('C5: agent write + concurrent source mode', () => {
  test('agent write while client types in source — both contributions preserved', async () => {
    const documentPath = `c5-basic-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await agentWriteMd(server.port, '# C5 Base\n', { documentPath, position: 'replace' });
      await pollUntil(() => client.ytext.toString().includes('C5 Base'), 5000);
      await awaitConvergedServerText(server, client);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\n\nC5-SOURCE-USER-HEADING\n\nUser paragraph.\n');
      });

      await pollUntil(
        () => serializeFragment(client.fragment).includes('C5-SOURCE-USER-HEADING'),
        5000,
      );
      await awaitConvergedServerText(server, client);

      await agentWriteMd(server.port, '\n\nC5-AGENT-CONTENT\n', {
        documentPath,
        position: 'append',
      });

      await assertConverged(
        [client],
        ['C5-SOURCE-USER-HEADING', 'User paragraph', 'C5-AGENT-CONTENT'],
      );
    } finally {
      await client.cleanup();
    }
  });

  test('agent write with seed content + source edit — seed and both edits survive', async () => {
    const documentPath = `c5-seed-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await agentWriteMd(server.port, '# Seed Heading\n\nSeed body text.', {
        documentPath,
        position: 'replace',
      });
      await pollUntil(() => client.ytext.toString().includes('Seed body text'), 5000);
      await awaitConvergedServerText(server, client);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\n\nC5-SEED-SOURCE-ADDITION\n');
      });

      await pollUntil(
        () => serializeFragment(client.fragment).includes('C5-SEED-SOURCE-ADDITION'),
        5000,
      );
      await awaitConvergedServerText(server, client);

      await agentWriteMd(server.port, '\n\nC5-SEED-AGENT-APPEND\n', {
        documentPath,
        position: 'append',
      });

      await assertConverged(
        [client],
        ['Seed Heading', 'Seed body text', 'C5-SEED-SOURCE-ADDITION', 'C5-SEED-AGENT-APPEND'],
      );

      const text = client.ytext.toString();
      const seedCount = text.split('Seed body text').length - 1;
      expect(seedCount).toBe(1);
    } finally {
      await client.cleanup();
    }
  });

  test('agent write + source mode with two clients — all contributions converge', async () => {
    const documentPath = `c5-multi-${crypto.randomUUID()}.md`;
    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      clients[0].doc.transact(() => {
        clients[0].ytext.insert(0, '# C5-MULTI-A\n\n');
      });

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(0, 'C5-MULTI-B\n\n');
      });

      await pollUntil(
        () =>
          clients[0].ytext.toString().includes('C5-MULTI-B') &&
          clients[1].ytext.toString().includes('C5-MULTI-A'),
        5000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);

      await agentWriteMd(server.port, '\n\nC5-MULTI-AGENT\n', {
        documentPath,
        position: 'append',
      });

      await assertConverged(clients, ['C5-MULTI-A', 'C5-MULTI-B', 'C5-MULTI-AGENT']);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('sequential agent then source — bridge invariant holds at each step', async () => {
    const documentPath = `c5-seq-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await agentWriteMd(server.port, '# C5-SEQ-AGENT-FIRST\n\nAgent content.', {
        documentPath,
        position: 'replace',
      });
      await pollUntil(() => client.ytext.toString().includes('C5-SEQ-AGENT-FIRST'), 5000);
      await awaitConvergedServerText(server, client);

      assertBridgeInvariant(client.ytext, client.fragment);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\n\nC5-SEQ-SOURCE-SECOND\n');
      });

      await assertConverged(
        [client],
        ['C5-SEQ-AGENT-FIRST', 'Agent content', 'C5-SEQ-SOURCE-SECOND'],
      );
    } finally {
      await client.cleanup();
    }
  });

  test('rapid agent writes interleaved with source edits — no content loss', async () => {
    const documentPath = `c5-rapid-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await agentWriteMd(server.port, '# Rapid Source Test\n', {
        documentPath,
        position: 'replace',
      });
      await pollUntil(() => client.ytext.toString().includes('Rapid Source Test'), 5000);
      await awaitConvergedServerText(server, client);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\n\nC5-RAPID-SOURCE-0\n');
      });

      await pollUntil(() => serializeFragment(client.fragment).includes('C5-RAPID-SOURCE-0'), 5000);
      await awaitConvergedServerText(server, client);

      await agentWriteMd(server.port, '\n\nC5-RAPID-AGENT-0\n', {
        documentPath,
        position: 'append',
      });
      await pollUntil(() => client.ytext.toString().includes('C5-RAPID-AGENT-0'), 5000);
      await awaitConvergedServerText(server, client);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\n\nC5-RAPID-SOURCE-1\n');
      });

      await assertConverged(
        [client],
        ['Rapid Source Test', 'C5-RAPID-SOURCE-0', 'C5-RAPID-AGENT-0', 'C5-RAPID-SOURCE-1'],
      );
    } finally {
      await client.cleanup();
    }
  });

  test.todo('an agent markdown prepend reaches the fragment in the right order');
});
