import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  documentIdOf,
  fetchDocumentHeadings,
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

const TRICKY_DOC = [
  '---',
  'title: Outline parity',
  '# a YAML comment, not a heading',
  '---',
  '',
  '# Notes',
  '',
  '## Notes',
  '',
  '## 東京',
  '',
  '## 東京',
  '',
  '```yaml',
  '# electron-builder.yml',
  '```',
  '',
  '~~~bash',
  '## still inside a tilde fence',
  '~~~',
  '',
  '#NoSpace',
  '',
  '####### Seven',
  '',
  '### Section 8.9',
  '',
  '###### Deepest *emphasis*',
  '',
].join('\n');

const EXPECTED = [
  { level: 1, text: 'Notes', slug: 'notes' },
  { level: 2, text: 'Notes', slug: 'notes-1' },
  { level: 2, text: '東京', slug: '東京' },
  { level: 2, text: '東京', slug: '東京-1' },
  { level: 3, text: 'Section 8.9', slug: 'section-8-9' },
  { level: 6, text: 'Deepest *emphasis*', slug: 'deepest-emphasis' },
];

async function serverHeadings(documentPath: string) {
  const res = await fetchDocumentHeadings(
    server.port,
    await documentIdOf(server.port, documentPath),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Array<{ level: number; text: string; slug: string }> })
    .items;
}

describe('the outline derived from a synced client Y.Text matches listDocumentHeadings', () => {
  test('frontmatter, duplicate slugs, code fences and rejected hash lines agree byte for byte', async () => {
    const documentPath = `outline-parity-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    try {
      await agentWriteMd(server.port, TRICKY_DOC, { documentPath, position: 'replace' });
      await pollUntil(() => client.ytext.toString().includes('Deepest'), 5_000);
      await awaitConvergedServerText(server, client);

      const local = extractHeadings(client.ytext.toString());
      expect(local).toEqual(EXPECTED);
      expect(await serverHeadings(documentPath)).toEqual(local);

      const peer = await createTestClient(server.port, documentPath, {
        skipInvariantWatcher: true,
      });
      try {
        peer.ytext.insert(peer.ytext.length, '\n## Notes\n\n## Added By Peer\n');
        await pollUntil(() => client.ytext.toString().includes('Added By Peer'), 5_000);
        await awaitConvergedServerText(server, client);

        const afterPeer = extractHeadings(client.ytext.toString());
        expect(afterPeer.slice(-2)).toEqual([
          { level: 2, text: 'Notes', slug: 'notes-2' },
          { level: 2, text: 'Added By Peer', slug: 'added-by-peer' },
        ]);
        expect(await serverHeadings(documentPath)).toEqual(afterPeer);
      } finally {
        await peer.cleanup();
      }
    } finally {
      await client.cleanup();
    }
  });
});
