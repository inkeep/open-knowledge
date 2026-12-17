import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { plainText, xmlTextContaining } from '../../../server/src/fragment-text.test-helper.ts';
import { PARSER_OVERFLOW_NEST } from '../../../server/src/parser-overflow-nest.test-helper.ts';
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

const UNPARSEABLE = `${PARSER_OVERFLOW_NEST}deep`;
const MISMATCHED = '<Foo>broken</Bar>';

function holdsRawFallback(fragment: Y.XmlFragment): boolean {
  return fragment
    .toArray()
    .some((child) => child instanceof Y.XmlElement && child.nodeName === 'rawMdxFallback');
}

describe('C18: a rich-text edit on a recovered page keeps the bytes outside the edit on every client', () => {
  test.each([
    ['one newline before a first block that parses', `\nIntro\n\n${UNPARSEABLE}\n\nAnother\n`],
    ['one newline before a broken first block', `\n${MISMATCHED}\n\nAnother\n`],
    ['a byte-order mark', `\uFEFFIntro\n\n${MISMATCHED}\n\nAnother\n`],
    ['runs of extra blank lines', `Intro\n\n\n\n${MISMATCHED}\n\n\nAnother\n`],
    [
      'frontmatter and two blank lines',
      `---\ntitle: T\n---\n\n\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
    ],
  ])('a page with %s', async (_name, page) => {
    const documentPath = `c18-recovered-${crypto.randomUUID()}.md`;
    const edited = page.replace('Another', 'ZZ Another');
    const clients = await createTestClients(server.port, { count: 2, documentPath });
    try {
      await agentWriteMd(server.port, page, { documentPath, position: 'replace' });
      await pollUntil(
        () => clients.every((c) => c.ytext.toString() === page && holdsRawFallback(c.fragment)),
        10_000,
      );
      for (const c of clients) await awaitConvergedServerText(server, c);

      const [editor] = clients;
      editor.doc.transact(() => {
        const node = xmlTextContaining(editor.fragment, 'Another');
        node.insert(plainText(node).indexOf('Another'), 'ZZ ');
      });
      await pollUntil(
        () => clients.every((c) => c.ytext.toString().includes('ZZ Another')),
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
