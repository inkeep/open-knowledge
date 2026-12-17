import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  createTestServer,
  listDocumentVersions,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;

afterEach(async () => {
  await server?.cleanup();
  server = undefined;
});

describe('agent writes on the store-backed host', () => {
  test('each write is in its document history as soon as the write answers', async () => {
    server = await createTestServer();

    await agentWriteMd(server.port, '# Doc A\n', {
      documentPath: 'coalesce-a.md',
      position: 'replace',
      agentId: 'coalesce-writer',
      agentName: 'Coalesce Writer',
    });
    await agentWriteMd(server.port, '# Doc B\n', {
      documentPath: 'coalesce-b.md',
      position: 'replace',
      agentId: 'coalesce-writer',
      agentName: 'Coalesce Writer',
    });

    const bodyA = await listDocumentVersions(server.baseUrl, 'coalesce-a.md');
    expect(bodyA.items.length).toBeGreaterThanOrEqual(1);
    const bodyB = await listDocumentVersions(server.baseUrl, 'coalesce-b.md');
    expect(bodyB.items.length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
