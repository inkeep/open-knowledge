import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import { awaitFileWatcherIndexed, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-depth1-')));
  writeFileSync(join(contentDir, 'README.md'), '# Readme\n');
  mkdirSync(join(contentDir, 'with-kids', 'grandchild'), { recursive: true });
  writeFileSync(join(contentDir, 'with-kids', 'child.md'), '# Child\n');
  writeFileSync(join(contentDir, 'with-kids', 'grandchild', 'deep.md'), '# Deep\n');
  mkdirSync(join(contentDir, 'empty-dir'), { recursive: true });
  server = await createTestServer({ contentDir, keepContentDir: false });
  await awaitFileWatcherIndexed(server, 'README.md');
}, 30_000);

afterAll(async () => {
  await server.cleanup();
});

const childrenOf = (path?: string) => readBrainListing(server.port, { recursive: false, path });

describe('files listing of direct children', () => {
  test('a non-recursive root listing returns only immediate children, not descendants', async () => {
    const body = await childrenOf();
    const paths = body.items.map(listingEntryPath);

    expect(paths).toContain('README.md');
    expect(paths).toContain('with-kids');
    expect(paths).toContain('empty-dir');

    expect(paths).not.toContain('with-kids/child.md');
    expect(paths).not.toContain('with-kids/grandchild');
    expect(paths).not.toContain('with-kids/grandchild/deep.md');
  });

  test('folder children carry hasChildren reflecting whether the subtree is non-empty', async () => {
    const body = await childrenOf();

    const withKids = body.items.find((e) => e.kind === 'folder' && e.path === 'with-kids');
    const emptyDir = body.items.find((e) => e.kind === 'folder' && e.path === 'empty-dir');

    expect(withKids?.hasChildren).toBe(true);
    expect(emptyDir?.hasChildren).toBe(false);
  });

  test('a non-recursive listing scoped to a subdir returns that dir’s immediate children only', async () => {
    const body = await childrenOf('with-kids');
    const paths = body.items.map(listingEntryPath);

    expect(paths).toContain('with-kids/child.md');
    expect(paths).toContain('with-kids/grandchild');

    expect(paths).not.toContain('with-kids/grandchild/deep.md');

    const grandchild = body.items.find(
      (e) => e.kind === 'folder' && e.path === 'with-kids/grandchild',
    );
    expect(grandchild?.hasChildren).toBe(true);
  });

  test('a recursive listing still returns descendants, each folder with whether it holds anything', async () => {
    const body = await readBrainListing(server.port, { recursive: true });
    const paths = body.items.map(listingEntryPath);
    expect(paths).toContain('with-kids/grandchild/deep.md');
    const folders = body.items.filter((e) => e.kind === 'folder');
    expect(folders.find((e) => e.path === 'with-kids/grandchild')?.hasChildren).toBe(true);
  });
});
