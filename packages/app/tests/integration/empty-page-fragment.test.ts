import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { seedEmptyFragment } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  createDocument,
  createTestClient,
  createTestServer,
  getServerState,
  pollUntil,
  type TestClient,
  type TestServer,
  unloadDocument,
  waitForSync,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function newPage(prefix: string): Promise<string> {
  const docName = `${prefix}-${crypto.randomUUID()}`;
  return docName;
}

function onDisk(docName: string): string | null {
  const path = join(server.contentDir, `${docName}.md`);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function blocks(client: TestClient): unknown[] {
  return client.fragment.toArray().map((node) => node.toJSON());
}

function expectSeededFromLineage(docName: string): void {
  const fragment = getServerState(server, docName)?.fragment;
  const document = fragment?.doc;
  if (!fragment || !document) throw new Error(`${docName} is not loaded on the server`);
  const lifecycle = document.getMap('lifecycle');
  const docId = lifecycle.get(LINEAGE_DOC_ID_KEY);
  const epoch = lifecycle.get(LINEAGE_EPOCH_KEY);
  if (typeof docId !== 'string' || typeof epoch !== 'string')
    throw new Error(`${docName} loaded without its lineage`);
  const probe = new Y.Doc();
  try {
    seedEmptyFragment(probe, { docId, epoch });
    const seed = probe.getXmlFragment('default').get(0) as Y.XmlElement;
    expect((fragment.get(0) as Y.XmlElement)._item?.id.client).toBe(seed._item?.id.client);
  } finally {
    probe.destroy();
  }
  expect(document.store.pendingStructs).toBeNull();
  expect(document.store.pendingDs).toBeNull();
}

function nextEvent(client: TestClient, event: 'synced' | 'disconnect'): Promise<void> {
  return new Promise((resolve) => {
    const once = (): void => {
      client.provider.off(event, once);
      resolve();
    };
    client.provider.on(event, once);
  });
}

async function disconnect(client: TestClient): Promise<void> {
  const disconnected = nextEvent(client, 'disconnect');
  client.provider.disconnect();
  await disconnected;
}

async function reconnect(client: TestClient): Promise<void> {
  const synced = nextEvent(client, 'synced');
  await client.provider.connect();
  await synced;
}

function typeInto(client: TestClient, text: string): void {
  const paragraph = client.fragment.get(0) as Y.XmlElement;
  client.doc.transact(() => {
    paragraph.insert(0, [new Y.XmlText(text)]);
  });
}

describe('a page nobody has typed in', () => {
  test('opens with one empty paragraph and an empty source', async () => {
    const client = await createTestClient(server.port, await newPage('empty'));
    try {
      expect(blocks(client)).toEqual(['<paragraph></paragraph>']);
      expect(client.ytext.toString()).toBe('');
      expect(getServerState(server, client.docName)?.fragment.length).toBe(1);
    } finally {
      await client.cleanup();
    }
  });

  test('reopens with one paragraph and leaves the file as it was', async () => {
    const docName = await newPage('empty-reopen');
    const first = await createTestClient(server.port, docName);
    const fileBefore = onDisk(docName);
    await first.cleanup();
    await unloadDocument(server, docName, { whenLoaded: true });
    const second = await createTestClient(server.port, docName);
    try {
      expect(blocks(second)).toEqual(['<paragraph></paragraph>']);
      expect(onDisk(docName)).toBe(fileBefore);
    } finally {
      await second.cleanup();
    }
  });

  test('a client that kept the page across a server reload still sees one paragraph', async () => {
    const client = await createTestClient(server.port, await newPage('empty-kept'));
    try {
      await disconnect(client);
      await unloadDocument(server, client.docName, { whenLoaded: true });
      await reconnect(client);
      expect(blocks(client)).toEqual(['<paragraph></paragraph>']);
      expect(getServerState(server, client.docName)?.fragment.length).toBe(1);
      expectSeededFromLineage(client.docName);
    } finally {
      await client.cleanup();
    }
  });
});

describe('a view opened on a page before the page is created', () => {
  function openView(docName: string, doc: Y.Doc): HocuspocusProvider {
    return new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `ws://127.0.0.1:${server.port}/collab`,
      name: docName,
      document: doc,
    });
  }

  test('opens empty and writes nothing while the page is missing, and a view opened after an empty create shows one paragraph', async () => {
    const docName = `empty-late-${crypto.randomUUID()}`;
    const early = new Y.Doc();
    const missing = openView(docName, early);
    try {
      await waitForSync(missing);
      expect(early.getXmlFragment('default').length).toBe(0);
      expect(onDisk(docName)).toBeNull();
    } finally {
      missing.destroy();
      early.destroy();
    }
    await unloadDocument(server, docName, { whenLoaded: true });

    await createDocument(server, `${docName}.md`);
    const late = new Y.Doc();
    const created = openView(docName, late);
    try {
      await waitForSync(created);
      expect(
        late
          .getXmlFragment('default')
          .toArray()
          .map((node) => node.toJSON()),
      ).toEqual(['<paragraph></paragraph>']);
      expect(late.getText('source').toString()).toBe('');
    } finally {
      created.destroy();
      late.destroy();
    }
  });
});

describe('text typed into the first paragraph of an empty page', () => {
  test('survives a server reload without a second paragraph', async () => {
    const docName = await newPage('empty-typed');
    const writer = await createTestClient(server.port, docName);
    typeInto(writer, 'hello');
    await pollUntil(
      () => getServerState(server, docName)?.ytext.toString().trim() === 'hello',
      5_000,
      20,
      'the typed text to reach the source',
    );
    await disconnect(writer);
    await unloadDocument(server, docName, { whenLoaded: true });
    const reader = await createTestClient(server.port, docName);
    try {
      expect(blocks(reader)).toEqual(['<paragraph>hello</paragraph>']);
      expect(reader.ytext.toString().trim()).toBe('hello');
      expectSeededFromLineage(docName);
      await reconnect(writer);
      expect(blocks(writer)).toEqual(['<paragraph>hello</paragraph>']);
      expect(getServerState(server, docName)?.fragment.length).toBe(1);
    } finally {
      await reader.cleanup();
      await writer.cleanup();
    }
  });
});

describe('a file written outside the app into a page nobody has typed in', () => {
  test('shows only the file in the open editor and in a reload', async () => {
    const docName = await newPage('empty-external');
    const editor = await createTestClient(server.port, docName);
    try {
      expect(blocks(editor)).toEqual(['<paragraph></paragraph>']);
      writeFileSync(join(server.contentDir, `${docName}.md`), 'Written outside.\n');
      await pollUntil(
        () => editor.ytext.toString() === 'Written outside.\n',
        30_000,
        50,
        'the file to reach the open editor',
      );
      expect(blocks(editor)).toEqual(['<paragraph>Written outside.</paragraph>']);
      await disconnect(editor);
      await unloadDocument(server, docName, { whenLoaded: true });
      const reader = await createTestClient(server.port, docName);
      try {
        expect(blocks(reader)).toEqual(['<paragraph>Written outside.</paragraph>']);
        expect(getServerState(server, docName)?.fragment.doc?.store.pendingStructs).toBeNull();
      } finally {
        await reader.cleanup();
      }
    } finally {
      await editor.cleanup();
    }
  });
});
