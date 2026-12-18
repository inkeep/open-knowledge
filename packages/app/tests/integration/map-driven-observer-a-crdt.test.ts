import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClients,
  createTestServer,
  pollUntil,
  readTestDoc,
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

async function awaitConvergence(clients: TestClient[], markers: string[]): Promise<void> {
  for (const marker of markers) {
    for (const client of clients) {
      await pollUntil(() => client.ytext.toString().includes(marker), 5000);
    }
  }
  for (const client of clients) await awaitConvergedServerText(server, client);
}

describe('map-driven Observer A — cross-CRDT integration', () => {
  test('(a) two-client concurrent edits converge to byte-identical Y.Text', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'MAP-DRIVEN-A-WYSIWYG');
      appendParagraph(clients[1], 'MAP-DRIVEN-B-WYSIWYG');

      await awaitConvergence(clients, ['MAP-DRIVEN-A-WYSIWYG', 'MAP-DRIVEN-B-WYSIWYG']);

      const ytexts = clients.map((c) => c.ytext.toString());
      expect(ytexts[1]).toBe(ytexts[0]);

      for (const client of clients) {
        assertBridgeInvariant(client.ytext, client.fragment);
      }
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('(b) per-replica AC1 ≡ post-convergence AC1 — non-overlapping splices preserve each others bytes', async () => {
    const clients = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      appendParagraph(clients[0], 'AC1-NONOVERLAP-CLIENT-A');
      await awaitConvergence(clients, ['AC1-NONOVERLAP-CLIENT-A']);

      appendParagraph(clients[0], 'AC1-NONOVERLAP-EDIT-A');
      appendParagraph(clients[1], 'AC1-NONOVERLAP-EDIT-B');

      await awaitConvergence(clients, [
        'AC1-NONOVERLAP-CLIENT-A',
        'AC1-NONOVERLAP-EDIT-A',
        'AC1-NONOVERLAP-EDIT-B',
      ]);

      for (const client of clients) {
        const text = client.ytext.toString();
        expect(text).toContain('AC1-NONOVERLAP-CLIENT-A');
        expect(text).toContain('AC1-NONOVERLAP-EDIT-A');
        expect(text).toContain('AC1-NONOVERLAP-EDIT-B');
      }

      const ytexts = clients.map((c) => c.ytext.toString());
      expect(ytexts[1]).toBe(ytexts[0]);

      for (const client of clients) {
        assertBridgeInvariant(client.ytext, client.fragment);
      }
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('(c) indented-JSX doc converges within byte budget, no Step duplication (PRD-7110 amplifier)', async () => {
    const documentPath = `map-driven-jsx-${crypto.randomUUID()}.md`;
    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true },
    });
    try {
      const seed =
        '<Steps>\n\n<Step>\n\nSTEP-ALPHA-BODY paragraph.\n\n</Step>\n\n<Step>\n\nSTEP-BRAVO-BODY paragraph.\n\n</Step>\n\n</Steps>\n';
      await agentWriteMd(server.port, seed, { documentPath, position: 'replace' });
      await awaitConvergence(clients, ['STEP-ALPHA-BODY', 'STEP-BRAVO-BODY']);

      appendParagraph(clients[0], 'MAP-JSX-EDIT-A');
      appendParagraph(clients[1], 'MAP-JSX-EDIT-B');
      await awaitConvergence(clients, [
        'STEP-ALPHA-BODY',
        'STEP-BRAVO-BODY',
        'MAP-JSX-EDIT-A',
        'MAP-JSX-EDIT-B',
      ]);

      const ytexts = clients.map((c) => c.ytext.toString());
      expect(ytexts[1]).toBe(ytexts[0]);
      for (const client of clients) assertBridgeInvariant(client.ytext, client.fragment);

      const converged = ytexts[0];
      for (const marker of [
        'STEP-ALPHA-BODY',
        'STEP-BRAVO-BODY',
        'MAP-JSX-EDIT-A',
        'MAP-JSX-EDIT-B',
      ]) {
        expect(converged.split(marker).length - 1).toBe(1);
      }
      const authoredBytes =
        Buffer.byteLength(seed) + Buffer.byteLength('MAP-JSX-EDIT-A MAP-JSX-EDIT-B');
      expect(Buffer.byteLength(converged)).toBeLessThanOrEqual(authoredBytes * 3);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  }, 30_000);
});

test('a Source paste continues after its first chunk when Visual closes the fence', async () => {
  const clients = await createTestClients(server.port, {
    count: 2,
    perClientOptions: { syncControl: true },
  });
  const [source, visual] = clients;
  const beforePaste = 'Untouched paragraph\n\n```html\n<div></div>\n```';
  const suffix = '\n\nExisting paragraph\n';
  const firstChunk = 'Paste header\n\nFirst chunk';
  const continuation = ' and its continuation';
  const following = 'Following paragraph';
  try {
    await agentWriteMd(server.port, beforePaste + suffix, {
      documentPath: source.documentPath,
      position: 'replace',
    });
    await pollUntil(() => clients.every((c) => c.ytext.toString() === beforePaste + suffix));
    source.ytext.insert(beforePaste.length, firstChunk);
    await pollUntil(() => visual.fragment.toString().includes(firstChunk));
    source.pauseSync();
    appendParagraph(visual, following);
    const closedSuffix = `\n\nExisting paragraph\n\`\`\`\n\n${following}\n`;
    await pollUntil(() => visual.ytext.toString().endsWith(closedSuffix));
    expect(source.ytext.toString()).toBe(beforePaste + firstChunk + suffix);
    source.ytext.insert(beforePaste.length + firstChunk.length, continuation);
    source.resumeSync();
    for (const client of clients) await awaitConvergedServerText(server, client);
    await assertAllConverged(clients);
    await server.settleLocalFiles();
    await pollUntil(() =>
      readTestDoc(server.contentDir, source.documentPath).includes(continuation),
    );
    const expected = beforePaste + firstChunk + continuation + closedSuffix;
    expect({
      source: source.ytext.toString(),
      visual: visual.ytext.toString(),
      saved: readTestDoc(server.contentDir, source.documentPath),
    }).toEqual({ source: expected, visual: expected, saved: expected });
  } finally {
    for (const client of clients) await client.cleanup();
  }
});
