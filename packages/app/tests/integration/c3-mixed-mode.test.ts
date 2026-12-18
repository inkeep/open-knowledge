import { getMetrics } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClients,
  createTestServer,
  getServerState,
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
        5000,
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

describe('C3: mixed-mode concurrent edits', () => {
  test('client A WYSIWYG + client B source — both contributions present', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'C3-WYSIWYG-FROM-A');

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(0, 'C3-SOURCE-FROM-B\n\n');
      });

      await assertConverged(clients, ['C3-WYSIWYG-FROM-A', 'C3-SOURCE-FROM-B']);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('a remote source edit followed by local typing exercises the spliced-body memo', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'C3-MEMO-SEED');
      await assertConverged(clients, ['C3-MEMO-SEED']);

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(0, 'C3-REMOTE-SOURCE\n\n');
      });
      await assertConverged(clients, ['C3-MEMO-SEED', 'C3-REMOTE-SOURCE']);

      const before = getMetrics();
      for (let i = 0; i < 4; i++) {
        appendParagraph(clients[0], `C3-MEMO-TYPED-${i}`);
        await awaitConvergedServerText(server, clients[0]);
      }
      const after = getMetrics();

      await assertConverged(clients, ['C3-REMOTE-SOURCE', 'C3-MEMO-TYPED-3']);
      expect(after.mapDrivenSpliceMemoHits).toBeGreaterThan(before.mapDrivenSpliceMemoHits);
      expect(
        (after.mapDrivenSpliceMemoSkips['entry-already-current'] ?? 0) -
          (before.mapDrivenSpliceMemoSkips['entry-already-current'] ?? 0),
      ).toBeGreaterThan(0);
      const serverBody = getServerState(server, clients[0].documentPath)?.fullMd ?? '';
      expect(serverBody).toContain('C3-REMOTE-SOURCE');
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('WYSIWYG + source with seed content — no content loss', async () => {
    const documentPath = `c3-seed-${crypto.randomUUID()}.md`;
    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      await agentWriteMd(server.port, '# Shared Base\n\nSeed content.', { documentPath });
      await pollUntil(() => clients[0].ytext.toString().includes('Seed content'), 5000);
      await pollUntil(() => clients[1].ytext.toString().includes('Seed content'), 5000);
      for (const c of clients) await awaitConvergedServerText(server, c);

      appendParagraph(clients[0], 'C3-MIXED-WYSIWYG');

      await pollUntil(
        () =>
          clients[1].ytext.toString().includes('C3-MIXED-WYSIWYG') &&
          serializeFragment(clients[1].fragment).includes('C3-MIXED-WYSIWYG'),
        5000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(clients[1].ytext.length, '\n\nC3-MIXED-SOURCE\n');
      });

      await assertConverged(clients, [
        'Shared Base',
        'Seed content',
        'C3-MIXED-WYSIWYG',
        'C3-MIXED-SOURCE',
      ]);

      for (const c of clients) {
        const text = c.ytext.toString();
        const seedCount = text.split('Seed content').length - 1;
        expect(seedCount).toBe(1);
      }
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('sequential mixed-mode: WYSIWYG first, then source — bridge invariant holds', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'C3-SEQ-WYSIWYG-FIRST');
      await pollUntil(() => clients[1].ytext.toString().includes('C3-SEQ-WYSIWYG-FIRST'), 5000);

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(clients[1].ytext.length, '\n\nC3-SEQ-SOURCE-SECOND\n');
      });

      await assertConverged(clients, ['C3-SEQ-WYSIWYG-FIRST', 'C3-SEQ-SOURCE-SECOND']);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('sequential mixed-mode: source first, then WYSIWYG — bridge invariant holds', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      clients[1].doc.transact(() => {
        clients[1].ytext.insert(0, '# C3-SOURCE-FIRST\n\n');
      });
      await pollUntil(
        () => serializeFragment(clients[0].fragment).includes('C3-SOURCE-FIRST'),
        5000,
      );

      appendParagraph(clients[0], 'C3-WYSIWYG-SECOND');

      await assertConverged(clients, ['C3-SOURCE-FIRST', 'C3-WYSIWYG-SECOND']);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('three clients: two WYSIWYG + one source — all contributions converge', async () => {
    const clients = await createTestClients(server.port, {
      count: 3,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'C3-THREE-WYSIWYG-A');

      appendParagraph(clients[1], 'C3-THREE-WYSIWYG-B');

      clients[2].doc.transact(() => {
        clients[2].ytext.insert(0, 'C3-THREE-SOURCE-C\n\n');
      });

      await assertConverged(clients, [
        'C3-THREE-WYSIWYG-A',
        'C3-THREE-WYSIWYG-B',
        'C3-THREE-SOURCE-C',
      ]);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('mixed-mode with agent write — all three write surfaces converge', async () => {
    const documentPath = `c3-agent-${crypto.randomUUID()}.md`;
    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'C3-AGENT-WYSIWYG');

      clients[1].doc.transact(() => {
        clients[1].ytext.insert(0, 'C3-AGENT-SOURCE\n\n');
      });

      await pollUntil(
        () =>
          clients[0].ytext.toString().includes('C3-AGENT-SOURCE') &&
          clients[1].ytext.toString().includes('C3-AGENT-WYSIWYG'),
        5000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);

      await agentWriteMd(server.port, '\n\nC3-AGENT-SERVER-WRITE\n', {
        documentPath,
        position: 'append',
      });

      await assertConverged(clients, [
        'C3-AGENT-WYSIWYG',
        'C3-AGENT-SOURCE',
        'C3-AGENT-SERVER-WRITE',
      ]);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });
});
