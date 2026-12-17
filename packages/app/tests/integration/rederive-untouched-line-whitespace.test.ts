import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type * as Y from 'yjs';
import { xmlTextContaining } from '../../../server/src/fragment-text.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentUndo,
  agentWriteMd,
  agentWriteMdSession,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  getServerState,
  pollUntil,
  serializeFragment,
  type TestClient,
  type TestServer,
} from './test-harness';

const SEED = '# All hands\n\n- Bob: started\n- Carol: started\n';
const BOB = 'Bob:';
const CAROL_LINE = '- Carol: started';
const AGENT_NOTE = 'Agent note.';
const SYNC_TIMEOUT_MS = 10_000;
const POLL_MS = 50;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function bobsItem(fragment: Y.XmlFragment): string {
  return xmlTextContaining(fragment, BOB).toString();
}

function serverDoc(documentPath: string) {
  const state = getServerState(server, documentPath);
  if (!state) throw new Error(`server holds no document named ${documentPath}`);
  return state;
}

function serverSourceLine(documentPath: string, needle: string): string | undefined {
  return serverDoc(documentPath)
    .ytext.toString()
    .split('\n')
    .find((line) => line.includes(needle));
}

async function openSeededDoc(
  clientCount: number,
): Promise<{ documentPath: string; clients: TestClient[] }> {
  const documentPath = `rederive-untouched-line-${crypto.randomUUID()}.md`;
  const clients: TestClient[] = [];
  for (let i = 0; i < clientCount; i++) {
    clients.push(await createTestClient(server.port, documentPath, { skipInvariantWatcher: true }));
  }
  await agentWriteMd(server.port, SEED, {
    documentPath,
    position: 'replace',
    agentId: `seed-${crypto.randomUUID().slice(0, 8)}`,
  });
  for (const client of clients) {
    await pollUntil(
      () => serializeFragment(client.fragment).includes(CAROL_LINE),
      SYNC_TIMEOUT_MS,
      POLL_MS,
      'the seed reaching every client',
    );
  }
  return { documentPath, clients };
}

async function bobTypesShippedWithTrailingSpace(bob: TestClient): Promise<void> {
  bob.doc.transact(() => {
    const node = xmlTextContaining(bob.fragment, BOB);
    node.insert(node.length, ' shipped ');
  });
  await pollUntil(
    () => serverSourceLine(bob.documentPath, BOB)?.trimEnd() === '- Bob: started shipped',
    SYNC_TIMEOUT_MS,
    POLL_MS,
    "Bob's words reaching the server source",
  );
  await awaitConvergedServerText(server, bob, { timeoutMs: SYNC_TIMEOUT_MS });
  expect(bobsItem(serverDoc(bob.documentPath).fragment)).toBe('Bob: started shipped ');
  expect(bobsItem(bob.fragment)).toBe('Bob: started shipped ');
}

async function expectTrailingSpaceSurvivesAndNextWordStaysApart(bob: TestClient): Promise<void> {
  await awaitConvergedServerText(server, bob, { timeoutMs: SYNC_TIMEOUT_MS });
  expect(bobsItem(serverDoc(bob.documentPath).fragment)).toBe('Bob: started shipped ');
  expect(bobsItem(bob.fragment)).toBe('Bob: started shipped ');

  bob.doc.transact(() => {
    const node = xmlTextContaining(bob.fragment, BOB);
    node.insert(node.length, 'item');
  });
  await pollUntil(
    () => serverSourceLine(bob.documentPath, BOB)?.endsWith('item') === true,
    SYNC_TIMEOUT_MS,
    POLL_MS,
    "Bob's next word reaching the server source",
  );
  await awaitConvergedServerText(server, bob, { timeoutMs: SYNC_TIMEOUT_MS });

  expect(serverSourceLine(bob.documentPath, BOB)).toBe('- Bob: started shipped item');
  expect(bobsItem(bob.fragment)).toBe('Bob: started shipped item');
  assertBridgeInvariant(bob.ytext, bob.fragment);
}

describe('a server re-derive caused by a write on another line', () => {
  test("a source-mode keystroke on the Carol line keeps the WYSIWYG typist's trailing space", async () => {
    const { clients } = await openSeededDoc(2);
    const [bob, carol] = clients;
    try {
      await bobTypesShippedWithTrailingSpace(bob);

      await pollUntil(
        () => carol.ytext.toString().includes('- Bob: started shipped'),
        SYNC_TIMEOUT_MS,
        POLL_MS,
        "Bob's words reaching the source-mode client",
      );
      carol.doc.transact(() => {
        const text = carol.ytext.toString();
        carol.ytext.insert(text.indexOf(CAROL_LINE) + CAROL_LINE.length, '!');
      });
      await pollUntil(
        () => serializeFragment(bob.fragment).includes(`${CAROL_LINE}!`),
        SYNC_TIMEOUT_MS,
        POLL_MS,
        "the server's re-derive of the Carol line reaching Bob",
      );

      await expectTrailingSpaceSurvivesAndNextWordStaysApart(bob);
    } finally {
      for (const client of clients) await client.cleanup();
    }
  });

  test("an agent append keeps the WYSIWYG typist's trailing space", async () => {
    const { documentPath, clients } = await openSeededDoc(1);
    const [bob] = clients;
    try {
      await bobTypesShippedWithTrailingSpace(bob);

      await agentWriteMd(server.port, `${AGENT_NOTE}\n`, {
        documentPath,
        position: 'append',
        agentId: `note-${crypto.randomUUID().slice(0, 8)}`,
      });
      await pollUntil(
        () => serializeFragment(bob.fragment).includes(AGENT_NOTE),
        SYNC_TIMEOUT_MS,
        POLL_MS,
        "the agent's appended note reaching Bob",
      );

      await expectTrailingSpaceSurvivesAndNextWordStaysApart(bob);
    } finally {
      for (const client of clients) await client.cleanup();
    }
  });

  test("an agent undo keeps the WYSIWYG typist's trailing space", async () => {
    const { documentPath, clients } = await openSeededDoc(1);
    const [bob] = clients;
    const agentSuffix = `undo-${crypto.randomUUID().slice(0, 8)}`;
    try {
      const session = await agentWriteMdSession(server.port, `${AGENT_NOTE}\n`, {
        documentPath,
        position: 'append',
        agentId: agentSuffix,
      });
      await pollUntil(
        () => serializeFragment(bob.fragment).includes(AGENT_NOTE),
        SYNC_TIMEOUT_MS,
        POLL_MS,
        "the agent's appended note reaching Bob",
      );

      await bobTypesShippedWithTrailingSpace(bob);

      await agentUndo(server.port, { documentPath, sessionId: session });
      await pollUntil(
        () =>
          !serverDoc(documentPath).ytext.toString().includes(AGENT_NOTE) &&
          !serializeFragment(bob.fragment).includes(AGENT_NOTE),
        SYNC_TIMEOUT_MS,
        POLL_MS,
        "the agent's undo reaching Bob",
      );

      await expectTrailingSpaceSurvivesAndNextWordStaysApart(bob);
    } finally {
      for (const client of clients) await client.cleanup();
    }
  });
});
