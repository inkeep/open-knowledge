import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fetchBrainListing } from '../../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { createTestServer, type PublicApiErrorBody, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('brain file listing envelope', () => {
  test('happy path answers a page of entries as application/json', async () => {
    const res = await fetchBrainListing(server.port, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const parsed = FilePageSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(Array.isArray(parsed.data.items)).toBe(true);
      expect(parsed.data.nextCursor).toBeNull();
    }
  });

  test('a whole-brain and a one-folder listing are both kept out of every cache', async () => {
    for (const query of [{ recursive: true }, { recursive: false }]) {
      const listing = await fetchBrainListing(server.port, query);
      expect(listing.status).toBe(200);
      expect(listing.headers.get('cache-control')).toBe('no-store');
      await listing.body?.cancel();
    }
  });

  test('a path that escapes the brain answers BAD_REQUEST', async () => {
    for (const recursive of [true, false]) {
      const res = await fetchBrainListing(server.port, { recursive, path: '../etc' });
      expect(res.status).toBe(400);
      const body = (await res.json()) as PublicApiErrorBody;
      expect(body).not.toHaveProperty('defined');
      expect(body.code).toBe('BAD_REQUEST');
      expect(body.message).toEqual(expect.any(String));
    }
  });
});
