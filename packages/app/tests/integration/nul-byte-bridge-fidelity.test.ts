import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createTestClients,
  createTestServer,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

const REPLACEMENT_CHARACTER = Buffer.from('\uFFFD');
const POLL_MS = 15_000;

let server: TestServer | undefined;
let clients: TestClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.cleanup();
  if (server) {
    await server.cleanup();
    server = undefined;
  }
});

function nulOffsets(bytes: Buffer): number[] {
  const offsets: number[] = [];
  for (let at = bytes.indexOf(0); at !== -1; at = bytes.indexOf(0, at + 1)) offsets.push(at);
  return offsets;
}

async function openPage(seed: string) {
  server = await createTestServer({ debounce: 50, maxDebounce: 200 });
  const active = server;
  const documentPath = `nul-${randomUUID()}.md`;
  const path = join(active.contentDir, documentPath);
  writeFileSync(path, seed);
  await active.settleLocalFiles();
  clients = await createTestClients(active.port, {
    count: 1,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true, resetOnCleanup: false },
  });
  const client = clients[0];
  if (!client) throw new Error('client setup failed');
  await pollUntil(() => client.ytext.toString() === seed, POLL_MS);
  const disk = () => readFileSync(path);
  const settled = async (done: (bytes: Buffer) => boolean) => {
    await pollUntil(async () => {
      await active.settleLocalFiles();
      return done(disk());
    }, POLL_MS);
    return disk();
  };
  const writeOutside = async (text: string, marker: string) => {
    writeFileSync(path, text);
    await active.settleLocalFiles();
    await pollUntil(() => client.ytext.toString().includes(marker), POLL_MS);
  };
  return { client, disk, settled, writeOutside };
}

function appendToParagraph(client: TestClient, containing: string, text: string): void {
  client.doc.transact(() => {
    for (const node of client.fragment.toArray()) {
      if (!(node instanceof Y.XmlElement) || node.nodeName !== 'paragraph') continue;
      const inline = node.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
      if (inline === undefined || !inline.toString().includes(containing)) continue;
      inline.insert(inline.length, text);
      return;
    }
    throw new Error(`no paragraph holds ${containing}`);
  });
}

test('an outside change to an open page keeps every NUL the page already held', async () => {
  const seed = '# T\n\nal\u0000pha\n\nbravo\n';
  const page = await openPage(seed);
  appendToParagraph(page.client, 'bravo', ' edited');
  const edited = await page.settled((bytes) => bytes.includes(' edited'));
  expect(nulOffsets(edited)).toEqual(nulOffsets(Buffer.from(seed)));

  const outside = `${edited.toString()}\ncharlie\n`;
  await page.writeOutside(outside, 'charlie');
  const after = await page.settled((bytes) => bytes.includes('charlie'));

  expect(after).toEqual(Buffer.from(outside));
  expect(page.client.ytext.toString()).toBe(outside);
});

test('an outside change that brings NUL into an open page lands byte for byte', async () => {
  const page = await openPage('# T\n\nalpha\n\nbravo\n');
  const outside = '# T\n\nal\u0000pha\n\nbravo\n';

  await page.writeOutside(outside, '\u0000');
  const after = await page.settled((bytes) => bytes.includes('al') && !bytes.includes('alpha'));

  expect(after).toEqual(Buffer.from(outside));
  expect(page.client.ytext.toString()).toBe(outside);
});

test('editing one paragraph leaves the NUL in another paragraph on disk', async () => {
  const seed = '# T\n\nal\u0000pha\n\nbravo\n\nchar\u0000lie\n';
  const page = await openPage(seed);

  appendToParagraph(page.client, 'bravo', ' edited');
  const after = await page.settled((bytes) => bytes.includes(' edited'));

  expect(after.toString()).toBe('# T\n\nal\u0000pha\n\nbravo edited\n\nchar\u0000lie\n');
  expect(after.includes(REPLACEMENT_CHARACTER)).toBe(false);
});

test('editing a NUL paragraph keeps its NUL and every other byte on disk', async () => {
  const seed = '# T\n\nal\u0000pha\n\nbravo\n\nchar\u0000lie\n';
  const page = await openPage(seed);

  appendToParagraph(page.client, 'pha', ' edited');
  const after = await page.settled((bytes) => bytes.includes(' edited'));

  expect(after.toString()).toBe('# T\n\nal\u0000pha edited\n\nbravo\n\nchar\u0000lie\n');
  expect(after.includes(REPLACEMENT_CHARACTER)).toBe(false);
});

test('opening a NUL page and closing it leaves its bytes as they were', async () => {
  const seed = '# T\n\nal\u0000pha\n\nbravo\n';
  const page = await openPage(seed);
  for (const client of clients.splice(0)) await client.cleanup();
  await server?.settleLocalFiles();

  expect(page.disk()).toEqual(Buffer.from(seed));
});
