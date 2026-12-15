import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type BrainListingQuery,
  listingEntryPath,
  readBrainListing,
} from '../brain-listing.test-helper';
import { createTestServer, type TestServer } from './test-harness';

const VISIBLE_TOKEN = 'zzcontroltoken';
const OK_TOKEN = 'zzoktemplatetoken';
const SHARED_TOKEN = 'zzsharedranktoken';
let server: TestServer;

async function listedPaths(query: BrainListingQuery): Promise<string[]> {
  return (await readBrainListing(server.port, query)).items.map(listingEntryPath);
}

function hasOkSegment(p: string): boolean {
  return p.split('/').includes('.openknowledge');
}

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-config-folder-listing-')));
  writeFileSync(
    join(contentDir, `${VISIBLE_TOKEN}.md`),
    `# ${SHARED_TOKEN}\n\n${VISIBLE_TOKEN} body\n`,
  );
  mkdirSync(join(contentDir, '.openknowledge', 'templates'), { recursive: true });
  writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), '');
  writeFileSync(
    join(contentDir, '.openknowledge', 'templates', `${OK_TOKEN}.md`),
    `# ${SHARED_TOKEN}\n\n${OK_TOKEN} body\n`,
  );
  mkdirSync(join(contentDir, '.openknowledge', 'worktrees', 'checkout'), { recursive: true });
  writeFileSync(
    join(contentDir, '.openknowledge', 'worktrees', 'checkout', 'README.md'),
    '# checkout\n',
  );
  server = await createTestServer({ contentDir, keepContentDir: false });
}, 60_000);

afterAll(async () => {
  await server.cleanup();
});

describe('config folder listing', () => {
  test('the watcher index keeps non-skill .openknowledge content out', async () => {
    const paths = await listedPaths({});
    const nonCarveOutOkPaths = paths.filter(
      (p) => hasOkSegment(p) && p !== '.openknowledge' && !p.startsWith('.openknowledge/skills/'),
    );
    expect(nonCarveOutOkPaths).toEqual([]);
    expect(paths).toContain(VISIBLE_TOKEN);
  }, 30_000);
});
