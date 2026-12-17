import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  awaitConvergedServerText,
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

async function settle(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(25);
  }
}

async function seedDocument(raw: string): Promise<TestClient[]> {
  const documentPath = `repeated-lines-${crypto.randomUUID()}.md`;
  const clients = await createTestClients(server.port, {
    count: 2,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true },
  });
  await agentWriteMd(server.port, raw, { documentPath, position: 'replace' });
  await pollUntil(
    () => clients.every((c) => c.ytext.toString() === raw && serializeFragment(c.fragment) === raw),
    10_000,
    50,
    'the seed to reach every peer',
  );
  return clients;
}

function paragraph(text: string): Y.XmlElement {
  const node = new Y.XmlElement('paragraph');
  node.insert(0, [new Y.XmlText(text)]);
  return node;
}

function retype(fragment: Y.XmlFragment, index: number, text: string): void {
  const node = fragment.get(index);
  if (!(node instanceof Y.XmlElement) || node.nodeName !== 'paragraph') {
    throw new Error(`block ${index} is not a paragraph`);
  }
  const run = node.get(0);
  if (!(run instanceof Y.XmlText)) throw new Error(`paragraph ${index} holds no text`);
  run.delete(0, run.length);
  run.insert(0, text);
}

async function expectEverywhere(clients: TestClient[], expected: string): Promise<void> {
  await settle(
    () =>
      clients.every(
        (c) => c.ytext.toString() === expected && serializeFragment(c.fragment) === expected,
      ),
    6000,
  );
  for (const c of clients) {
    expect(c.ytext.toString()).toBe(expected);
    expect(serializeFragment(c.fragment)).toBe(expected);
  }
  expect(await awaitConvergedServerText(server, clients[1])).toBe(expected);
  const documentPath = clients[0].documentPath;
  await settle(() => readTestDoc(server.contentDir, documentPath) === expected, 10_000);
  expect(readTestDoc(server.contentDir, documentPath)).toBe(expected);
}

describe('Observer A writes the edited fragment when the document repeats lines', () => {
  test('deleting the trailing line break in the same update as other edits reaches Y.Text on the server and every peer', async () => {
    const clients = await seedDocument('Draft\n\nFinal\n\nDraft\n\n');
    try {
      const a = clients[0];
      a.doc.transact(() => {
        a.fragment.delete(0, 1);
        retype(a.fragment, 1, 'Final');
        a.fragment.delete(a.fragment.length - 1, 1);
      });

      await expectEverywhere(clients, 'Final\n\nFinal\n');
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('dragging a block below two blocks that end with its text keeps every block once', async () => {
    const clients = await seedDocument('<!-- note -->\n\ndone\n\nundone\n\nundone\n');
    try {
      const a = clients[0];
      a.doc.transact(() => {
        a.fragment.delete(1, 1);
        a.fragment.insert(a.fragment.length, [paragraph('done')]);
      });

      await expectEverywhere(clients, '<!-- note -->\n\nundone\n\nundone\n\ndone\n');
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });
});
