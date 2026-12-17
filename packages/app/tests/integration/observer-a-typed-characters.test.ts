import { OBSERVER_SYNC_ORIGIN } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  assertAllConverged,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const WORDS = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');

const PAST_SERVER_FRESHNESS_WINDOW_MS = 2_200;

const ROUTES = [
  { route: 'map-driven splice', prefix: '' },
  { route: 'map-driven splice beside a comment block', prefix: '<!-- note -->\n\n' },
] as const;

function seedFor(prefix: string): string {
  return `${prefix}# Title\n\n${WORDS}\n\nTail paragraph.\n`;
}

function findXmlText(node: Y.XmlFragment | Y.XmlElement, needle: string): Y.XmlText | null {
  for (let i = 0; i < node.length; i++) {
    const child = node.get(i);
    if (child instanceof Y.XmlText) {
      if (child.toString().includes(needle)) return child;
    } else if (child instanceof Y.XmlElement) {
      const found = findXmlText(child, needle);
      if (found) return found;
    }
  }
  return null;
}

function typeBefore(client: TestClient, word: string, ch: string): void {
  const target = findXmlText(client.fragment, word);
  if (!target) throw new Error(`no XmlText holds ${word}`);
  const offset = target.toString().indexOf(word);
  client.doc.transact(() => target.applyDelta([{ retain: offset }, { insert: ch }]));
}

function recordServerObserverWrites(documentPath: string): {
  bytes: () => number;
  stop: () => void;
} {
  const serverDoc = server.hocuspocus.documents.get(documentPath);
  if (!serverDoc) throw new Error(`server has no document ${documentPath}`);
  let bytes = 0;
  const onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === OBSERVER_SYNC_ORIGIN) bytes += update.byteLength;
  };
  serverDoc.on('update', onUpdate);
  return { bytes: () => bytes, stop: () => serverDoc.off('update', onUpdate) };
}

async function seededPair(prefix: string, syncControlSecond = false): Promise<TestClient[]> {
  const documentPath = `typed-chars-${crypto.randomUUID()}.md`;
  const writer = await createTestClient(server.port, documentPath);
  const peer = await createTestClient(server.port, documentPath, {
    syncControl: syncControlSecond,
  });
  const seed = seedFor(prefix);
  writer.doc.transact(() => writer.ytext.insert(0, seed));
  for (const client of [writer, peer]) {
    await pollUntil(() => client.ytext.toString() === seed, 5000, 50, 'the seed to sync');
    await pollUntil(
      () => findXmlText(client.fragment, 'word2999') !== null,
      5000,
      50,
      'the seed to derive into the fragment',
    );
  }
  await wait(300);
  return [writer, peer];
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('Observer A stores only the characters a WYSIWYG keystroke typed', () => {
  for (const { route, prefix } of ROUTES) {
    test(`${route}: one keystroke in a long paragraph reaches every peer as an update the size of the keystroke`, async () => {
      const clients = await seededPair(prefix);
      const writes = recordServerObserverWrites(clients[0].documentPath);
      try {
        typeBefore(clients[0], 'word1500', 'Z');
        for (const client of clients) {
          await pollUntil(() => client.ytext.toString().includes('Zword1500'), 5000, 50);
        }
        await assertAllConverged(clients, { timeout: 5000 });
        expect(await awaitConvergedServerText(server, clients[1])).toBe(
          seedFor(prefix).replace('word1500', 'Zword1500'),
        );
        expect(writes.bytes()).toBeGreaterThan(0);
        expect(writes.bytes()).toBeLessThan(256);
      } finally {
        writes.stop();
        for (const client of clients) await client.cleanup();
      }
    });

    test(`${route}: two peers typing in the same paragraph at once both land once, in place`, async () => {
      const clients = await seededPair(prefix);
      const writes = recordServerObserverWrites(clients[0].documentPath);
      try {
        typeBefore(clients[0], 'word1500', 'Z');
        typeBefore(clients[1], 'word2000', 'Q');
        for (const client of clients) {
          await pollUntil(
            () =>
              client.ytext.toString().includes('Zword1500') &&
              client.ytext.toString().includes('Qword2000'),
            5000,
            50,
          );
        }
        await assertAllConverged(clients, { timeout: 5000 });
        const converged = clients[0].ytext.toString();
        expect(converged).toBe(
          seedFor(prefix).replace('word1500', 'Zword1500').replace('word2000', 'Qword2000'),
        );
        expect(occurrences(converged, 'word2999')).toBe(1);
        expect(writes.bytes()).toBeLessThan(512);
      } finally {
        writes.stop();
        for (const client of clients) await client.cleanup();
      }
    });

    test(`${route}: a source edit made on the same line before the keystroke arrived keeps its place`, async () => {
      const clients = await seededPair(prefix, true);
      const [wysiwyg, source] = clients;
      try {
        await wait(PAST_SERVER_FRESHNESS_WINDOW_MS);
        source.pauseSync();
        typeBefore(wysiwyg, 'word1500', 'Z');
        await pollUntil(
          async () => (await awaitConvergedServerText(server, wysiwyg)).includes('Zword1500'),
          5000,
          50,
          'the server to apply the keystroke',
        );

        const offset = source.ytext.toString().indexOf('word2000');
        source.doc.transact(() => source.ytext.insert(offset, 'Q'));
        source.resumeSync();

        for (const client of clients) {
          await pollUntil(
            () =>
              client.ytext.toString().includes('Zword1500') &&
              client.ytext.toString().includes('Qword2000'),
            5000,
            50,
          );
        }
        await assertAllConverged(clients, { timeout: 5000 });
        const converged = wysiwyg.ytext.toString();
        expect(converged).toBe(
          seedFor(prefix).replace('word1500', 'Zword1500').replace('word2000', 'Qword2000'),
        );
        expect(await awaitConvergedServerText(server, source)).toBe(converged);
      } finally {
        for (const client of clients) await client.cleanup();
      }
    });
  }
});
