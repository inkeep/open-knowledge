import type {
  CloudLocalOnlyEntry,
  CloudLocalOnlyListRequest,
  CloudLocalOnlyListResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import type {
  DirectoryListingSource,
  DirectoryPage,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { withLocalOnlyEntries } from './file-tree-local-only-source';
import type { FileEntry } from './file-tree-utils';

const sort = { order: 'default', lexicographic: 'default', reverse: false } as const;

function request(path: string, cursor?: string, limit = 50): DirectoryPageRequest {
  return {
    path,
    sort,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  };
}

function folder(path: string): FileEntry {
  return { kind: 'folder', path, size: 0, modified: '', hasChildren: true };
}

function doc(documentPath: string): FileEntry {
  return { kind: 'document', documentPath, docExt: '.md', size: 1, modified: '' };
}

type CloudPages = Record<string, DirectoryPageResult[]>;

function cloudSource(pages: CloudPages, revisions: Record<string, string | null> = {}) {
  const asked: string[] = [];
  const source: DirectoryListingSource = {
    async listPage(req) {
      asked.push(`${req.path}@${req.cursor ?? ''}`);
      const index = req.cursor === undefined ? 0 : Number(req.cursor.slice(1));
      return pages[req.path]?.[index] ?? { kind: 'missing' };
    },
    async readRevisions(paths) {
      return {
        kind: 'revisions',
        revisions: new Map(paths.map((path) => [path, revisions[path] ?? null])),
      };
    },
  };
  return { source, asked };
}

function cloudPage(
  entries: FileEntry[],
  nextCursor: string | null,
  revision = '7',
): DirectoryPageResult {
  const page: DirectoryPage = { entries, nextCursor, revision };
  return { kind: 'page', page };
}

function disk(listing: Record<string, readonly CloudLocalOnlyEntry[]>, revision = 100) {
  const asked: CloudLocalOnlyListRequest[] = [];
  return {
    asked,
    bridge: {
      async listLocalOnly(req: CloudLocalOnlyListRequest): Promise<CloudLocalOnlyListResult> {
        asked.push(req);
        const entries = listing[req.path];
        if (entries === undefined) return { ok: false, reason: 'not-found' };
        const offset = req.cursor === undefined ? 0 : Number(req.cursor);
        const end = offset + req.limit;
        return {
          ok: true,
          entries: entries.slice(offset, end),
          nextCursor: end < entries.length ? String(end) : null,
          totalCount: entries.length,
          revision,
        };
      },
    },
  };
}

async function drain(source: DirectoryListingSource, path: string, limit = 50) {
  const entries: FileEntry[] = [];
  let cursor: string | undefined;
  let last: DirectoryPage | undefined;
  do {
    const result = await source.listPage(request(path, cursor, limit));
    if (result.kind !== 'page') return { result, entries, last };
    entries.push(...result.page.entries);
    last = result.page;
    cursor = result.page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { result: undefined, entries, last };
}

describe('with hidden files shown', () => {
  test('a path spelled like a folder ID cannot change the disk rows hidden in the folder', async () => {
    const cloud = cloudSource({
      docs: [cloudPage([doc('docs/readme.md')], null)],
      same: [cloudPage([], null)],
    });
    const local = disk({ docs: [{ name: 'readme.md', kind: 'file' }] });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => true);
    const first = await source.listPage({ ...request('docs'), folderId: 'same' });
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('Missing local cursor');
    await source.listPage(request('same'));
    const next = await source.listPage({
      ...request('docs', first.page.nextCursor),
      folderId: 'same',
    });
    expect(next.kind === 'page' && next.page.entries).toEqual([]);
  });

  test('appends disk-only entries after the Cloud entries, marked as only on this computer', async () => {
    const cloud = cloudSource({ '': [cloudPage([folder('notes'), doc('readme')], null)] });
    const local = disk({
      '': [
        { name: '.claude', kind: 'folder' },
        { name: '.env', kind: 'file' },
      ],
    });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => true);

    const { entries } = await drain(source, '');

    expect(entries).toEqual([
      folder('notes'),
      doc('readme'),
      expect.objectContaining({ kind: 'folder', path: '.claude', localOnly: true }),
      expect.objectContaining({ kind: 'asset', path: '.env', assetExt: 'env', localOnly: true }),
    ]);
  });

  test('pages Cloud first, then the disk', async () => {
    const cloud = cloudSource({
      '': [cloudPage([folder('a')], 'c1'), cloudPage([folder('b')], null)],
    });
    const local = disk({
      '': [
        { name: '.x', kind: 'file' },
        { name: '.y', kind: 'file' },
      ],
    });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => true);

    const { entries } = await drain(source, '', 1);

    expect(entries.map((entry) => ('path' in entry ? entry.path : entry.documentPath))).toEqual([
      'a',
      'b',
      '.x',
      '.y',
    ]);
  });

  test('lists a folder Cloud does not have from the disk alone', async () => {
    const cloud = cloudSource({});
    const local = disk({ '.git': [{ name: 'HEAD', kind: 'file' }] });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => true);

    const { entries } = await drain(source, '.git');

    expect(entries).toEqual([
      expect.objectContaining({ kind: 'asset', path: '.git/HEAD', localOnly: true }),
    ]);
  });

  test('keeps a folder Cloud also lists as a Cloud folder, without a disk copy', async () => {
    const cloud = cloudSource({ '.claude': [cloudPage([folder('.claude/skills')], null)] });
    const local = disk({
      '.claude': [
        { name: 'settings.json', kind: 'file' },
        { name: 'skills', kind: 'folder' },
      ],
    });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => true);

    const { entries } = await drain(source, '.claude');

    expect(entries).toEqual([
      folder('.claude/skills'),
      expect.objectContaining({ kind: 'asset', path: '.claude/settings.json', localOnly: true }),
    ]);
  });

  test('still answers missing when neither Cloud nor the disk has the folder', async () => {
    const source = withLocalOnlyEntries(cloudSource({}).source, disk({}).bridge, () => true);

    expect((await source.listPage(request('gone'))).kind).toBe('missing');
  });

  test('shows Cloud entries alone when the disk cannot be read', async () => {
    const cloud = cloudSource({ '': [cloudPage([folder('notes')], null)] });
    const source = withLocalOnlyEntries(cloud.source, disk({}).bridge, () => true);

    const { entries, last } = await drain(source, '');

    expect(entries).toEqual([folder('notes')]);
    expect(last?.revision).toBe('7');
  });

  test('a change on disk changes the folder revision', async () => {
    const cloud = cloudSource({}, { '': '7' });
    const before = withLocalOnlyEntries(cloud.source, disk({ '': [] }, 100).bridge, () => true);
    const after = withLocalOnlyEntries(cloud.source, disk({ '': [] }, 101).bridge, () => true);

    const first = await before.readRevisions([''], new AbortController().signal);
    const second = await after.readRevisions([''], new AbortController().signal);

    expect(first.kind === 'revisions' && second.kind === 'revisions').toBe(true);
    if (first.kind === 'revisions' && second.kind === 'revisions')
      expect(first.revisions.get('')).not.toBe(second.revisions.get(''));
  });

  test('a disk-only folder keeps a revision, so a refresh does not drop it', async () => {
    const source = withLocalOnlyEntries(
      cloudSource({}).source,
      disk({ '.git': [] }).bridge,
      () => true,
    );

    const result = await source.readRevisions(['.git'], new AbortController().signal);

    expect(result.kind === 'revisions' && result.revisions.get('.git')).not.toBeNull();
  });
});

describe('with hidden files hidden', () => {
  test('lists and revises exactly as Cloud does, without asking the disk', async () => {
    const cloud = cloudSource(
      { '': [cloudPage([folder('notes')], null)] },
      { '': '7', '.git': null },
    );
    const local = disk({ '': [{ name: '.env', kind: 'file' }], '.git': [] });
    const source = withLocalOnlyEntries(cloud.source, local.bridge, () => false);

    const { entries } = await drain(source, '');
    const revisions = await source.readRevisions(['', '.git'], new AbortController().signal);

    expect(entries).toEqual([folder('notes')]);
    expect(revisions).toEqual({
      kind: 'revisions',
      revisions: new Map([
        ['', '7'],
        ['.git', null],
      ]),
    });
    expect(local.asked).toEqual([]);
  });
});
