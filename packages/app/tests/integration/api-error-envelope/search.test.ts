import { SearchSuccessSchema } from '@inkeep/openknowledge-core';
import { BRAIN_SEARCH_QUERY_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api-values';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  brainApiUrl,
  createTestServer,
  type PublicApiErrorBody,
  searchBrain,
  type TestServer,
} from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('searchBrain envelope', () => {
  test('happy path answers the search result as JSON', async () => {
    const res = await vi.waitFor(
      async () => {
        const answered = await searchBrain(server.port, { query: 'hello' });
        expect(answered.status).toBe(200);
        return answered;
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);

    const parsed = SearchSuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.items).toEqual(expect.any(Array));
  });

  test.each([
    ['an over-long query', { query: 'x'.repeat(BRAIN_SEARCH_QUERY_MAX_LENGTH + 1) }],
    ['a blank query', { query: '   ' }],
    ['a limit above 100', { query: 'hello', limit: 101 }],
    ['an unknown key', { query: 'hello', extra: true }],
  ])('%s is refused with BAD_REQUEST', async (_label, body) => {
    const res = await searchBrain(server.port, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
  });

  test.each(['GET', 'POST', 'PATCH'])('a %s matches no operation', async (method) => {
    const res = await fetch(brainApiUrl(server.port, 'search'), { method });
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });
});
