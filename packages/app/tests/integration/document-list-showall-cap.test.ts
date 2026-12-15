import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  fetchBrainListing,
  listingEntryPath,
  readBrainListing,
} from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { awaitFileWatcherIndexed, createTestServer, type TestServer } from './test-harness';

const FIXTURE_FILE_COUNT = 25;
let server: TestServer;

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-showall-cap-')));
  for (let i = 0; i < FIXTURE_FILE_COUNT; i++) {
    const name = `file-${String(i).padStart(2, '0')}.md`;
    writeFileSync(join(contentDir, name), `# File ${i}\n`);
  }
  server = await createTestServer({ contentDir, keepContentDir: false });
  await awaitFileWatcherIndexed(server, 'file-00.md');
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function fetchFirstPage(limit: number) {
  const res = await fetchBrainListing(server.port, { limit });
  expect(res.ok).toBe(true);
  return FilePageSchema.parse(await res.json());
}

describe('listing pages', () => {
  test('a small page limit walks every entry once through nextCursor', async () => {
    const whole = await readBrainListing(server.port);
    const first = await fetchFirstPage(7);
    expect(first.items).toHaveLength(7);
    expect(first.nextCursor).toEqual(expect.any(String));
    const paged = await readBrainListing(server.port, { limit: 7 });
    expect(paged.items.map(listingEntryPath)).toEqual(whole.items.map(listingEntryPath));
    expect(new Set(paged.items.map(listingEntryPath)).size).toBe(paged.items.length);
    expect(paged.items.filter((entry) => entry.kind === 'document')).toHaveLength(
      FIXTURE_FILE_COUNT,
    );
  });
});
