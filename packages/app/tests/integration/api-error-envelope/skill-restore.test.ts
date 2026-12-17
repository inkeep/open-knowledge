import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { createTestServer, fetchDocumentLookup, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

describe('skill history', () => {
  test('an unknown skill yields no document ID for its history → 404 naming the document', async () => {
    const res = await fetchDocumentLookup(server.port, '.openknowledge/skills/ghost/SKILL.md');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
    });
  });
});
