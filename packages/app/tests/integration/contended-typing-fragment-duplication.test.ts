/**
 * Why the assertion is at the server Y.Text level: that is the authoritative source persisted to
 * disk and converged to every peer (precedent #ytext-is-truth, Y.Text-is-truth).
 */
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  awaitDocQuiescence,
  createTestClient,
  createTestServer,
  getServerState,
  type TestClient,
  type TestServer,
} from './test-harness';

const STEPS_UNCLOSED = [
  '## Guide',
  '',
  'Intro paragraph.',
  '',
  '<Tabs>',
  '',
  '<Tab>',
  '',
  'Step one body.',
  '',
].join('\n');
const CLOSING = '</Tab>\n\n</Tabs>\n';

let server: TestServer;
let client: TestClient;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await client?.cleanup();
  await server?.cleanup();
});

test('concurrent client structural replace vs Observer-B rewrite must not duplicate the Step subtree', async () => {
  client = await createTestClient(server.port, undefined, {
    syncControl: true,
    skipInvariantWatcher: true,
  });

  client.doc.transact(() => {
    client.ytext.insert(0, STEPS_UNCLOSED);
  });
  await awaitDocQuiescence(client.doc, { timeoutMs: 10_000, idleTicks: 5 });

  const pre = getServerState(server, client.documentPath);
  expect(pre).not.toBeNull();
  expect(pre?.ytext.toString().match(/Step one body\./g)?.length).toBe(1);

  client.pauseSync();

  let at = client.ytext.length;
  for (const ch of CLOSING) {
    client.doc.transact(() => {
      client.ytext.insert(at, ch);
    });
    at += 1;
  }

  expect(client.fragment.length).toBeGreaterThanOrEqual(5);
  const fallback = new Y.XmlElement('rawMdxFallback');
  fallback.setAttribute('reason', 'Unregistered component: Step');
  fallback.insert(0, [new Y.XmlText('<Tab>\n\nStep one body.\n\n</Tab>')]);
  client.doc.transact(() => {
    client.fragment.delete(2, 3);
    client.fragment.insert(2, [fallback]);
  });

  client.resumeSync();
  await awaitDocQuiescence(client.doc, { timeoutMs: 15_000, idleTicks: 10 });

  const post = getServerState(server, client.documentPath);
  expect(post).not.toBeNull();
  const bytes = post?.ytext.toString() ?? '';

  expect(bytes.match(/Step one body\./g)?.length ?? 0).toBe(1);
  expect(bytes.match(/<Tab>/g)?.length ?? 0).toBe(1);
  expect(bytes.match(/<Tabs>/g)?.length ?? 0).toBe(1);

  expect(post?.md.match(/Step one body\./g)?.length ?? 0).toBe(1);
  expect(post?.md.match(/<Tab>/g)?.length ?? 0).toBe(1);
}, 30_000);
