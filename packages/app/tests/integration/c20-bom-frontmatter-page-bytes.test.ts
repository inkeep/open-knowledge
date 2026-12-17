import { readFmMap } from '@inkeep/openknowledge-core';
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
  frontmatterPatchRequest,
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

const LF_PAGE = '\uFEFF---\ntitle: T\n---\n\nIntro\n\nAnother\n';
const CRLF_PAGE = '\uFEFF---\r\ntitle: T\r\n---\r\n\r\nIntro\r\n\r\nAnother\r\n';

describe('C20: a page whose frontmatter follows a byte-order mark keeps the mark, the fences and the frontmatter on every client', () => {
  test.each([
    ['an edit in a later block', LF_PAGE, 'Another'],
    ['an edit in the first block', LF_PAGE, 'Intro'],
    ['an edit in a later block of a CRLF page', CRLF_PAGE, 'Another'],
    ['an edit in the first block of a CRLF page', CRLF_PAGE, 'Intro'],
  ])('%s', async (_name, page, editBefore) => {
    const documentPath = `c20-bom-frontmatter-${crypto.randomUUID()}.md`;
    const edited = page.replace(editBefore, `ZZ ${editBefore}`);
    const clients = await createTestClients(server.port, { count: 2, documentPath });
    try {
      await agentWriteMd(server.port, page, { documentPath, position: 'replace' });
      await pollUntil(
        () =>
          clients.every(
            (c) => c.ytext.toString() === page && findXmlTextContaining(c.fragment, editBefore),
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
        expect(readFmMap(c.ytext.toString())).toEqual({ title: 'T' });
        expect(c.fragment.length).toBe(2);
      }
      await assertAllConverged(clients);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });

  test('a frontmatter patch over HTTP rewrites only the frontmatter', async () => {
    const documentPath = `c20-bom-frontmatter-patch-${crypto.randomUUID()}.md`;
    const patched = LF_PAGE.replace('title: T', 'title: U');
    const clients = await createTestClients(server.port, { count: 2, documentPath });
    try {
      await agentWriteMd(server.port, LF_PAGE, { documentPath, position: 'replace' });
      await pollUntil(() => clients.every((c) => c.ytext.toString() === LF_PAGE), 10_000);
      for (const c of clients) await awaitConvergedServerText(server, c);

      const res = await frontmatterPatchRequest(server, documentPath, { set: { title: 'U' } });
      expect(res.status).toBe(200);
      await pollUntil(() => clients.every((c) => c.ytext.toString().includes('title: U')), 10_000);

      for (const c of clients) {
        expect(await awaitConvergedServerText(server, c)).toBe(patched);
        expect(c.ytext.toString()).toBe(patched);
      }
      await assertAllConverged(clients);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  });
});
