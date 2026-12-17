import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { plainText, xmlTextContaining } from '../../../server/src/fragment-text.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  createTestClient,
  createTestServer,
  pollUntil,
  readTestDoc,
  type TestServer,
} from './test-harness';

const PAGE =
  '[link][ref1]\n\n[ref1]: https://example.com\n\n<Foo>broken</Bar>\n\nAnother [link][ref1]\n';
const RICH_EDIT = 'ZZ ';
const EDITED = PAGE.replace('Another', `${RICH_EDIT}Another`);

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function insertInFragmentText(fragment: Y.XmlFragment, before: string, text: string): void {
  const node = xmlTextContaining(fragment, before);
  node.insert(plainText(node).indexOf(before), text);
}

describe('a page with a link definition before a block that fails to parse, shared by two clients', () => {
  test('after an agent writes it, a rich-text edit from one client leaves disk and both clients with one copy of the definition and only the edit', async () => {
    const documentPath = `carried-link-definitions-${randomUUID()}.md`;
    const editor = await createTestClient(server.port, documentPath);
    const viewer = await createTestClient(server.port, documentPath, {
      createOnStoreBacked: false,
    });
    try {
      await agentWriteMd(server.port, PAGE, { documentPath, position: 'replace' });
      await pollUntil(
        () =>
          editor.ytext.toString() === PAGE &&
          viewer.ytext.toString() === PAGE &&
          editor.fragment.length > 0,
        20_000,
        100,
        'both clients hold the written page',
      );
      expect(
        editor.fragment
          .toArray()
          .filter((child) => child instanceof Y.XmlElement && child.nodeName === 'rawMdxFallback'),
      ).toHaveLength(1);

      editor.doc.transact(() => insertInFragmentText(editor.fragment, 'Another', RICH_EDIT));

      await pollUntil(
        () =>
          readTestDoc(server.contentDir, documentPath).includes(`${RICH_EDIT}Another`) &&
          viewer.ytext.toString().includes(`${RICH_EDIT}Another`),
        20_000,
        100,
        'the edit reaches disk and the other client',
      );
      expect(readTestDoc(server.contentDir, documentPath)).toBe(EDITED);
      expect(editor.ytext.toString()).toBe(EDITED);
      expect(viewer.ytext.toString()).toBe(EDITED);
    } finally {
      await viewer.cleanup();
      await editor.cleanup();
    }
  }, 60_000);
});
