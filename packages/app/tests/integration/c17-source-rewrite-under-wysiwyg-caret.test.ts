import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  awaitConvergedServerText,
  createTestClient,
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

const ENV_KEYS = ['NODE_ENV', 'OK_RETHROW_BRIDGE_LOSS', 'OK_BRIDGE_THROW_ON_VIOLATION'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.NODE_ENV = 'production';
  delete process.env.OK_RETHROW_BRIDGE_LOSS;
  delete process.env.OK_BRIDGE_THROW_ON_VIOLATION;
});

const openClients: TestClient[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.cleanup()));
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const SEED =
  '---\ntitle: All hands\n---\n\n# All hands\n\n- Alice: started\n- Bob: started\n- Carol: started\n\nNotes go here.\n';

const LATER_BATCHES = [' the', ' release', ' notes', ' today'];

const PAST_FRESHNESS_QUIESCENCE_MS = 2_500;
const WITHIN_FRESHNESS_QUIESCENCE_MS = 300;

function aliceLine(markdown: string): string {
  return markdown.split('\n').find((line) => line.startsWith('- Alice:')) ?? '';
}

function findTextNode(root: Y.XmlFragment | Y.XmlElement, needle: string): Y.XmlText | null {
  for (let i = 0; i < root.length; i++) {
    const child = root.get(i);
    if (child instanceof Y.XmlText && child.toString().includes(needle)) return child;
    if (child instanceof Y.XmlElement) {
      const found = findTextNode(child, needle);
      if (found) return found;
    }
  }
  return null;
}

function aliceAppends(alice: TestClient, batch: string): void {
  const node = findTextNode(alice.fragment, 'Alice');
  if (!node) throw new Error('Alice list item is missing from the WYSIWYG fragment');
  alice.doc.transact(() => node.insert(node.length, batch));
}

function sourceEdits(source: TestClient, edit: (text: Y.Text, current: string) => void): void {
  source.doc.transact(() => edit(source.ytext, source.ytext.toString()));
}

function serverText(documentPath: string): string {
  return getServerState(server, documentPath)?.ytext.toString() ?? '';
}

function serverFragmentMd(documentPath: string): string {
  return getServerState(server, documentPath)?.md ?? '';
}

async function assertWholeDocumentConverged(alice: TestClient, source: TestClient): Promise<void> {
  await Promise.all(
    [alice, source].map((client) =>
      awaitConvergedServerText(server, client, { timeoutMs: 10_000 }),
    ),
  );
  await assertAllConverged([alice, source], { timeout: 10_000 });
}

interface AliceLines {
  serverText: string;
  serverFragment: string;
  aliceFragment: string;
  sourceText: string;
}

async function settledAliceLines(
  documentPath: string,
  alice: TestClient,
  source: TestClient,
): Promise<AliceLines> {
  const read = (): AliceLines => ({
    serverText: aliceLine(serverText(documentPath)),
    serverFragment: aliceLine(serverFragmentMd(documentPath)),
    aliceFragment: aliceLine(serializeFragment(alice.fragment)),
    sourceText: aliceLine(source.ytext.toString()),
  });
  const deadline = Date.now() + 10_000;
  for (;;) {
    const lines = read();
    const agreed = new Set(Object.values(lines)).size === 1;
    if (agreed || Date.now() > deadline) return lines;
    await wait(100);
  }
}

async function typeWhileSourcePeerRewrites(
  rewrite: 'replace-word' | 'delete-word',
): Promise<{ lines: AliceLines; alice: TestClient; source: TestClient }> {
  const documentPath = `c17-source-rewrite-${crypto.randomUUID()}.md`;
  const alice = await createTestClient(server.port, documentPath, {
    syncControl: true,
    skipInvariantWatcher: true,
  });
  openClients.push(alice);
  const source = await createTestClient(server.port, documentPath, { skipInvariantWatcher: true });
  openClients.push(source);
  await agentWriteMd(server.port, SEED, { documentPath, position: 'replace' });
  await pollUntil(
    () =>
      source.ytext.toString().includes('- Carol: started') &&
      serializeFragment(alice.fragment).includes('Alice: started'),
    5000,
    20,
    'both clients to receive the seed',
  );
  await wait(PAST_FRESHNESS_QUIESCENCE_MS);

  sourceEdits(source, (text, current) => {
    text.insert(current.indexOf('- Carol: started') + '- Carol: started'.length, ' (out)');
  });
  await pollUntil(() => serverText(documentPath).includes('(out)'), 5000, 10, 'the Carol edit');

  aliceAppends(alice, ' shipped');
  await pollUntil(
    () => source.ytext.toString().includes('- Alice: started shipped'),
    5000,
    10,
    'the source peer to receive " shipped"',
  );

  alice.pauseSync();
  sourceEdits(source, (text, current) => {
    const wordEnd = current.indexOf('- Alice: started shipped') + '- Alice: started shipped'.length;
    if (rewrite === 'replace-word') {
      text.delete(wordEnd - 'shipped'.length, 'shipped'.length);
      text.insert(wordEnd - 'shipped'.length, 'is on call');
    } else {
      text.delete(wordEnd - ' shipped'.length, ' shipped'.length);
    }
  });
  await pollUntil(
    () => !aliceLine(serverText(documentPath)).includes('shipped'),
    5000,
    10,
    'the server to receive the source rewrite',
  );

  for (const batch of LATER_BATCHES) {
    aliceAppends(alice, batch);
    await pollUntil(
      () => aliceLine(serverFragmentMd(documentPath)).includes(batch.trim()),
      5000,
      10,
      `the server to receive "${batch}"`,
    );
  }

  alice.resumeSync();
  for (let i = 0; i < 4; i++) {
    await wait(WITHIN_FRESHNESS_QUIESCENCE_MS);
    sourceEdits(source, (text, current) => {
      text.insert(current.indexOf('Notes go here.') + 'Notes go here.'.length, '.');
    });
  }
  await wait(PAST_FRESHNESS_QUIESCENCE_MS);
  sourceEdits(source, (text, current) => {
    text.insert(current.indexOf('Notes go here.') + 'Notes go here.'.length, '!');
  });

  return { lines: await settledAliceLines(documentPath, alice, source), alice, source };
}

describe('C17: a source peer rewrites the word before a WYSIWYG caret', () => {
  test('every batch Alice typed before receiving the rewrite lands once, after it, on every peer', async () => {
    const { lines, alice, source } = await typeWhileSourcePeerRewrites('replace-word');

    const expected = '- Alice: started is on call the release notes today';
    expect(lines).toEqual({
      serverText: expected,
      serverFragment: expected,
      aliceFragment: expected,
      sourceText: expected,
    });
    await assertWholeDocumentConverged(alice, source);
  });

  test('control: when the source peer deletes the word instead, every batch lands once on every peer', async () => {
    const { lines, alice, source } = await typeWhileSourcePeerRewrites('delete-word');

    const expected = '- Alice: started the release notes today';
    expect(lines).toEqual({
      serverText: expected,
      serverFragment: expected,
      aliceFragment: expected,
      sourceText: expected,
    });
    await assertWholeDocumentConverged(alice, source);
  });
});
