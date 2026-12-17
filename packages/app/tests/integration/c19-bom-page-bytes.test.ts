import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  findXmlTextContaining,
  plainText,
  xmlTextContaining,
} from '../../../server/src/fragment-text.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  awaitConvergedServerText,
  createTestClients,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('C19: a rich-text edit on a page that starts with a byte-order mark keeps every byte outside the edit on every client', () => {
  test.each([
    ['an edit in a later block', '\uFEFFIntro\n\nAnother\n', 'Another'],
    ['an edit in the first block', '\uFEFFIntro\n\nAnother\n', 'Intro'],
    ['an edit in a later block of a CRLF page', '\uFEFFIntro\r\n\r\nAnother\r\n', 'Another'],
    ['an edit in the first block of a CRLF page', '\uFEFFIntro\r\n\r\nAnother\r\n', 'Intro'],
  ])('%s', async (_name, page, editBefore) => {
    const documentPath = `c19-bom-${crypto.randomUUID()}.md`;
    const edited = page.replace(editBefore, `ZZ ${editBefore}`);
    const clients = await createTestClients(server.port, { count: 2, documentPath });
    try {
      await agentWriteMd(server.port, page, { documentPath, position: 'replace' });
      await pollUntil(
        () =>
          clients.every(
            (c) =>
              c.ytext.toString() === page && findXmlTextContaining(c.fragment, editBefore) !== null,
          ),
        10_000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);

      const [editor] = clients;
      editor.doc.transact(() => {
        const node = xmlTextContaining(editor.fragment, editBefore);
        node.insert(plainText(node).indexOf(editBefore), 'ZZ ');
      });
      await pollUntil(
        () => clients.every((c) => c.ytext.toString().includes(`ZZ ${editBefore}`)),
        10_000,
      );

      for (const c of clients) {
        expect(await awaitConvergedServerText(server, c)).toBe(edited);
        expect(c.ytext.toString()).toBe(edited);
      }
      await assertAllConverged(clients);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });
});
