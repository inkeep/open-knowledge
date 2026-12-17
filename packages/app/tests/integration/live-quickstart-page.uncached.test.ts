import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  awaitConvergedServerText,
  awaitDocQuiescence,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from './test-harness';

const QUICKSTART = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'docs',
  'content',
  'get-started',
  'quickstart.mdx',
);

describe('the live docs quickstart page through the bridge', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await createTestServer();
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await server.cleanup();
  });

  test('an agent write of the live quickstart page loads in a client byte for byte', async () => {
    const page = readFileSync(QUICKSTART, 'utf8');
    const documentPath = `live-quickstart-${crypto.randomUUID()}.md`;
    await agentWriteMd(server.port, page, { documentPath, position: 'replace' });
    const client = await createTestClient(server.port, documentPath);
    try {
      await awaitConvergedServerText(server, client);
      await awaitDocQuiescence(client.doc);
      expect(client.doc.getText('source').toString()).toBe(page);
    } finally {
      await client.cleanup();
    }
  });
});
