import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import type { FileId } from './file-id.ts';
import type { FolderEvent } from './folder-watcher.ts';
import {
  type DetectConfig,
  type DetectedOp,
  detectRenames as detectOps,
  type IdentityLookup,
  type PathIdentity,
} from './rename-detect.ts';
import { custodyLookup } from './rename-sync.ts';

const FOLDER = '/bound';
const abs = (rel: string): string => `${FOLDER}/${rel}`;

const add = (rel: string, content: string): FolderEvent => ({
  kind: 'add',
  relPath: rel,
  absPath: abs(rel),
  content,
});
const change = (rel: string, content: string): FolderEvent => ({
  kind: 'change',
  relPath: rel,
  absPath: abs(rel),
  content,
});
const unlink = (rel: string): FolderEvent => ({ kind: 'unlink', relPath: rel, absPath: abs(rel) });

type Recorded = Omit<PathIdentity, 'fileBirth'> & Partial<Pick<PathIdentity, 'fileBirth'>>;

function lookup(recorded: Record<string, Recorded>): IdentityLookup {
  const byPath: Record<string, PathIdentity> = Object.fromEntries(
    Object.entries(recorded).map(([rel, record]) => [rel, { fileBirth: null, ...record }]),
  );
  const records = Object.values(byPath);
  return {
    byPath: (rel) => byPath[rel] ?? null,
    byInode: (inode) => records.filter((record) => record.inode === inode),
    byContentHash: (hash) => records.filter((record) => record.contentHash === hash),
  };
}

const nothingVacated = async (): Promise<boolean> => false;
const noStalledRename = (): PathIdentity | null => null;

function detectRenames({
  inodeOf,
  birthOf = () => null,
  ...config
}: Omit<DetectConfig, 'vacated' | 'stalledRenameTo' | 'identityOf'> &
  Partial<Pick<DetectConfig, 'vacated' | 'stalledRenameTo'>> & {
    readonly inodeOf: (absPath: string) => FileId | null;
    readonly birthOf?: (absPath: string) => string | null;
  }): Promise<DetectedOp[]> {
  return detectOps({
    vacated: nothingVacated,
    stalledRenameTo: noStalledRename,
    ...config,
    identityOf: (absPath) => ({ inode: inodeOf(absPath), fileBirth: birthOf(absPath) }),
  });
}

function inodes(map: Record<string, FileId>): (absPath: string) => FileId | null {
  return (absPath) => map[absPath] ?? null;
}

const only = (ops: DetectedOp[], kind: DetectedOp['kind']): DetectedOp => {
  const matching = ops.filter((op) => op.kind === kind);
  expect(matching).toHaveLength(1);
  return matching[0] as DetectedOp;
};

describe('detectRenames', () => {
  test('pairs an unlink and add with the same inode as a rename (inode first)', async () => {
    const ops = await detectRenames({
      batch: [unlink('foo.md'), add('bar.md', '# Foo\n')],
      lookup: lookup({
        'foo.md': { docId: 'doc-1', relPath: 'foo.md', inode: '10', contentHash: 'stale' },
      }),
      inodeOf: inodes({ [abs('bar.md')]: '10' }),
    });

    const rename = only(ops, 'rename');
    expect(rename).toMatchObject({
      kind: 'rename',
      docId: 'doc-1',
      fromPath: 'foo.md',
      toPath: 'bar.md',
      pairedBy: 'inode',
      origin: 'batch',
    });
  });

  test('falls back to content-hash pairing when the inode is not preserved', async () => {
    const body = '# Foo\n\nbody\n';
    const ops = await detectRenames({
      batch: [unlink('foo.md'), add('bar.md', body)],
      lookup: lookup({
        'foo.md': {
          docId: 'doc-1',
          relPath: 'foo.md',
          inode: '10',
          contentHash: contentHash(body),
        },
      }),
      inodeOf: inodes({ [abs('bar.md')]: '77' }),
    });

    const rename = only(ops, 'rename');
    expect(rename).toMatchObject({
      docId: 'doc-1',
      fromPath: 'foo.md',
      toPath: 'bar.md',
      pairedBy: 'content-hash',
    });
  });

  test('a moved text document pairs by content with its new name before a same-stem page that receives the same bytes', async () => {
    const text = 'plain text\n';
    const ops = await detectRenames({
      batch: [unlink('README'), change('README.md', text), add('archive/README', text)],
      lookup: lookup({
        README: {
          docId: 'doc-text',
          relPath: 'README',
          inode: '10',
          contentHash: contentHash(text),
        },
        'README.md': {
          docId: 'doc-page',
          relPath: 'README.md',
          inode: '20',
          contentHash: contentHash('# Readme\n'),
        },
      }),
      inodeOf: inodes({ [abs('README.md')]: '20', [abs('archive/README')]: '77' }),
    });

    expect(only(ops, 'rename')).toMatchObject({
      docId: 'doc-text',
      fromPath: 'README',
      toPath: 'archive/README',
      pairedBy: 'content-hash',
    });
    expect(only(ops, 'edit')).toMatchObject({ docId: 'doc-page', relPath: 'README.md' });
  });

  test('a moved page pairs by content with its new name before another synced page that receives the same bytes', async () => {
    const body = '# Plan v2\n';
    const ops = await detectRenames({
      batch: [unlink('drafts/plan.md'), change('plan.md', body), add('archive/plan.md', body)],
      lookup: lookup({
        'drafts/plan.md': {
          docId: 'doc-draft',
          relPath: 'drafts/plan.md',
          inode: '10',
          contentHash: contentHash(body),
        },
        'plan.md': {
          docId: 'doc-plan',
          relPath: 'plan.md',
          inode: '20',
          contentHash: contentHash('# Plan v1\n'),
        },
      }),
      inodeOf: inodes({ [abs('plan.md')]: '20', [abs('archive/plan.md')]: '77' }),
    });

    expect(only(ops, 'rename')).toMatchObject({
      docId: 'doc-draft',
      toPath: 'archive/plan.md',
      pairedBy: 'content-hash',
    });
    expect(only(ops, 'edit')).toMatchObject({ docId: 'doc-plan', relPath: 'plan.md' });
  });

  test('does not pair an unrelated unlink and add — they degrade to delete and create', async () => {
    const ops = await detectRenames({
      batch: [unlink('foo.md'), add('unrelated.md', 'totally different\n')],
      lookup: lookup({
        'foo.md': { docId: 'doc-1', relPath: 'foo.md', inode: '10', contentHash: 'hA' },
      }),
      inodeOf: inodes({ [abs('unrelated.md')]: '99' }),
    });

    expect(ops.some((op) => op.kind === 'rename')).toBe(false);
    expect(only(ops, 'delete')).toMatchObject({ docId: 'doc-1', fromPath: 'foo.md' });
    expect(only(ops, 'create')).toMatchObject({ toPath: 'unrelated.md' });
  });

  test('carries a rename-plus-edit forward by inode with the edited content', async () => {
    const edited = '# Foo\n\nedited in the same window\n';
    const ops = await detectRenames({
      batch: [unlink('foo.md'), add('bar.md', edited)],
      lookup: lookup({
        'foo.md': {
          docId: 'doc-1',
          relPath: 'foo.md',
          inode: '10',
          contentHash: contentHash('# Foo\n'),
        },
      }),
      inodeOf: inodes({ [abs('bar.md')]: '10' }),
    });

    const rename = only(ops, 'rename');
    expect(rename).toMatchObject({ pairedBy: 'inode', toPath: 'bar.md', content: edited });
  });

  test('an inode match with a different birth time is an unrelated file on a reused inode, so it is a delete and a create', async () => {
    const ops = await detectRenames({
      batch: [unlink('note.md'), add('unrelated.md', '# Unrelated\n')],
      lookup: lookup({
        'note.md': {
          docId: 'doc-1',
          relPath: 'note.md',
          inode: '10',
          fileBirth: '1000500000000',
          contentHash: contentHash('# Note\n'),
        },
      }),
      inodeOf: inodes({ [abs('unrelated.md')]: '10' }),
      birthOf: () => '2000250000000',
    });

    expect(ops.some((op) => op.kind === 'rename')).toBe(false);
    expect(only(ops, 'delete')).toMatchObject({ docId: 'doc-1', fromPath: 'note.md' });
    expect(only(ops, 'create')).toMatchObject({ toPath: 'unrelated.md' });
  });

  test.each([
    { label: 'both birth times match', recorded: '1000500000000', observed: '1000500000000' },
    { label: 'the mapping recorded no birth time', recorded: null, observed: '1000500000000' },
    { label: 'the file reports no birth time', recorded: '1000500000000', observed: null },
  ])('an inode match pairs a rename-plus-edit when $label', async ({ recorded, observed }) => {
    const edited = '# Foo\n\nedited in the same window\n';
    const ops = await detectRenames({
      batch: [unlink('foo.md'), add('bar.md', edited)],
      lookup: lookup({
        'foo.md': {
          docId: 'doc-1',
          relPath: 'foo.md',
          inode: '10',
          fileBirth: recorded,
          contentHash: contentHash('# Foo\n'),
        },
      }),
      inodeOf: inodes({ [abs('bar.md')]: '10' }),
      birthOf: () => observed,
    });

    expect(only(ops, 'rename')).toMatchObject({
      docId: 'doc-1',
      pairedBy: 'inode',
      toPath: 'bar.md',
      content: edited,
    });
  });

  test('an unpaired add whose bytes match a deleted document is a plain create', async () => {
    const body = 'reappearing content\n';
    const ops = await detectRenames({
      batch: [add('reappear.md', body)],
      lookup: lookup({}),
      inodeOf: inodes({ [abs('reappear.md')]: '55' }),
    });

    expect(only(ops, 'create')).toMatchObject({ toPath: 'reappear.md', content: body });
    expect(ops).toHaveLength(1);
  });

  test('two identical-content adds with no prior mapping are two creates', async () => {
    const body = 'duplicated content\n';
    const ops = await detectRenames({
      batch: [add('first.md', body), add('second.md', body)],
      lookup: lookup({}),
      inodeOf: inodes({ [abs('first.md')]: '60', [abs('second.md')]: '61' }),
    });

    expect(ops.map((op) => op.kind)).toEqual(['create', 'create']);
    expect(ops.map((op) => (op.kind === 'create' ? op.toPath : ''))).toEqual([
      'first.md',
      'second.md',
    ]);
  });

  test('treats an unpaired create as a plain create', async () => {
    const ops = await detectRenames({
      batch: [add('brand-new.md', 'fresh\n')],
      lookup: lookup({}),
      inodeOf: inodes({ [abs('brand-new.md')]: '1' }),
    });

    expect(only(ops, 'create')).toMatchObject({ toPath: 'brand-new.md' });
  });

  test('a same-path delete and recreate with identical bytes produces no operation', async () => {
    const body = 'unchanged after the recreate\n';
    const ops = await detectRenames({
      batch: [unlink('hii.md'), add('hii.md', body)],
      lookup: lookup({
        'hii.md': {
          docId: 'doc-1',
          relPath: 'hii.md',
          inode: '10',
          contentHash: contentHash(body),
        },
      }),
      inodeOf: inodes({ [abs('hii.md')]: '77' }),
    });

    expect(ops).toEqual([]);
  });

  test('a same-path delete and recreate with new bytes is an edit, never a rename', async () => {
    const ops = await detectRenames({
      batch: [unlink('hii.md'), add('hii.md', 'rewritten by the checkout\n')],
      lookup: lookup({
        'hii.md': {
          docId: 'doc-1',
          relPath: 'hii.md',
          inode: '10',
          contentHash: contentHash('the previous body\n'),
        },
      }),
      inodeOf: inodes({ [abs('hii.md')]: '77' }),
    });

    expect(only(ops, 'edit')).toMatchObject({ docId: 'doc-1', relPath: 'hii.md' });
    expect(ops.some((op) => op.kind === 'rename' || op.kind === 'delete')).toBe(false);
  });

  test('a delete of one path and a create of another with identical bytes never rebinds', async () => {
    const body = 'identical bytes on both sides\n';
    const ops = await detectRenames({
      batch: [unlink('a.md'), add('b.md', body)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: null, contentHash: null },
      }),
      inodeOf: inodes({ [abs('b.md')]: '88' }),
    });

    expect(only(ops, 'delete')).toMatchObject({ docId: 'doc-a', fromPath: 'a.md' });
    expect(only(ops, 'create')).toMatchObject({ toPath: 'b.md' });
  });

  test('classifies a change to a bound path with new bytes as an edit', async () => {
    const ops = await detectRenames({
      batch: [change('foo.md', 'new body\n')],
      lookup: lookup({
        'foo.md': {
          docId: 'doc-1',
          relPath: 'foo.md',
          inode: '10',
          contentHash: contentHash('old body\n'),
        },
      }),
      inodeOf: inodes({}),
    });

    expect(only(ops, 'edit')).toMatchObject({ docId: 'doc-1', relPath: 'foo.md' });
  });

  test('suppresses a re-observed add whose bytes already match the bound mapping', async () => {
    const body = 'unchanged\n';
    const ops = await detectRenames({
      batch: [add('foo.md', body)],
      lookup: lookup({
        'foo.md': {
          docId: 'doc-1',
          relPath: 'foo.md',
          inode: '10',
          contentHash: contentHash(body),
        },
      }),
      inodeOf: inodes({ [abs('foo.md')]: '10' }),
    });

    expect(ops).toHaveLength(0);
  });
});

describe('detectRenames pairs an add with a mapping whose path is vacated, whatever batch its unlink lands in', () => {
  const BODY = '# Moved\n\nthe same bytes\n';
  const vacatedAt =
    (...relPaths: string[]) =>
    async (source: PathIdentity): Promise<boolean> =>
      relPaths.includes(source.relPath);

  test.each([
    {
      name: 'a save under another letter case of the page name',
      path: 'Readme.md',
      pages: {
        'Readme.md': { docId: 'doc-1', relPath: 'README.md', inode: '10', contentHash: 'h' },
      },
    },
    {
      name: 'a page that shares its file with another page still on disk',
      path: 'README.md',
      pages: {
        'README.md': { docId: 'doc-1', relPath: 'README.md', inode: '20', contentHash: 'h' },
        'peer.md': { docId: 'doc-2', relPath: 'peer.md', inode: '10', contentHash: 'p' },
      },
    },
  ])('$name is an edit of the page at that path', async ({ path, pages }) => {
    const ops = await detectRenames({
      batch: [change(path, BODY)],
      lookup: lookup(pages),
      inodeOf: inodes({ [abs(path)]: '10' }),
      vacated: vacatedAt('README.md'),
    });

    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'edit', docId: 'doc-1', relPath: 'README.md' });
  });

  test('an add whose inode a vacated mapping carries is a rename before the unlink arrives', async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: '10', contentHash: 'stale' },
      }),
      inodeOf: inodes({ [abs('b.md')]: '10' }),
      vacated: vacatedAt('a.md'),
    });

    expect(ops).toEqual([
      {
        kind: 'rename',
        docId: 'doc-a',
        fromPath: 'a.md',
        toPath: 'b.md',
        toInode: '10',
        contentHash: contentHash(BODY),
        content: BODY,
        pairedBy: 'inode',
        origin: 'vacated',
      },
    ]);
  });

  test("an add on a vacated mapping's inode with a different birth time is a create", async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY)],
      lookup: lookup({
        'a.md': {
          docId: 'doc-a',
          relPath: 'a.md',
          inode: '10',
          fileBirth: '1000500000000',
          contentHash: 'stale',
        },
      }),
      inodeOf: inodes({ [abs('b.md')]: '10' }),
      birthOf: () => '2000250000000',
      vacated: vacatedAt('a.md'),
    });

    expect(ops.some((op) => op.kind === 'rename')).toBe(false);
    expect(only(ops, 'create')).toMatchObject({ toPath: 'b.md' });
  });

  test('without a matching inode the add pairs by content hash', async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: '10', contentHash: contentHash(BODY) },
      }),
      inodeOf: inodes({ [abs('b.md')]: '99' }),
      vacated: vacatedAt('a.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({
      docId: 'doc-a',
      fromPath: 'a.md',
      pairedBy: 'content-hash',
    });
  });

  test('a matching mapping whose path is still on disk is a copy, so the add is a create', async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: '10', contentHash: contentHash(BODY) },
      }),
      inodeOf: inodes({ [abs('b.md')]: '10' }),
      vacated: vacatedAt(),
    });

    expect(ops.map((op) => op.kind)).toEqual(['create']);
  });

  test('an inode match outranks a content-hash match on another vacated mapping', async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY)],
      lookup: lookup({
        'by-hash.md': {
          docId: 'doc-hash',
          relPath: 'by-hash.md',
          inode: '20',
          contentHash: contentHash(BODY),
        },
        'by-inode.md': {
          docId: 'doc-inode',
          relPath: 'by-inode.md',
          inode: '10',
          contentHash: 'x',
        },
      }),
      inodeOf: inodes({ [abs('b.md')]: '10' }),
      vacated: vacatedAt('by-hash.md', 'by-inode.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({ docId: 'doc-inode', pairedBy: 'inode' });
  });

  test('one vacated mapping becomes one rename; a second add with its bytes is a create', async () => {
    const ops = await detectRenames({
      batch: [add('b.md', BODY), add('c.md', BODY)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: null, contentHash: contentHash(BODY) },
      }),
      inodeOf: inodes({ [abs('b.md')]: '11', [abs('c.md')]: '12' }),
      vacated: vacatedAt('a.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({ docId: 'doc-a', toPath: 'b.md' });
    expect(only(ops, 'create')).toMatchObject({ toPath: 'c.md' });
  });

  test('an extension-only rename in one batch is a rename of that document', async () => {
    const ops = await detectRenames({
      batch: [unlink('note.md'), add('note.mdx', BODY)],
      lookup: lookup({
        'note.md': {
          docId: 'note',
          relPath: 'note.md',
          inode: '10',
          contentHash: contentHash(BODY),
        },
      }),
      inodeOf: inodes({ [abs('note.mdx')]: '10' }),
      vacated: vacatedAt('note.md'),
    });

    expect(ops).toEqual([
      expect.objectContaining({
        kind: 'rename',
        docId: 'note',
        fromPath: 'note.md',
        toPath: 'note.mdx',
      }),
    ]);
  });

  test('a text document moved over its synced same-stem page is one move of the text document, which a byte-identical copy in the same batch does not take', async () => {
    const TEXT = 'plain text\n';
    const recorded = lookup({
      README: { docId: 'text', relPath: 'README', inode: '10', contentHash: contentHash(TEXT) },
      'README.md': {
        docId: 'page',
        relPath: 'README.md',
        inode: '11',
        contentHash: contentHash(BODY),
      },
      'retired.md': {
        docId: 'retired',
        relPath: 'retired.md',
        inode: '13',
        contentHash: contentHash(TEXT),
      },
    });
    for (const batch of [
      [unlink('README'), change('README.md', TEXT)],
      [unlink('README'), change('README.md', TEXT), add('copy.txt', TEXT)],
      [unlink('README'), unlink('retired.md'), change('README.md', TEXT)],
    ]) {
      const ops = await detectRenames({
        batch,
        lookup: recorded,
        inodeOf: inodes({ [abs('README.md')]: '10', [abs('copy.txt')]: '12' }),
      });
      expect(ops.filter((op) => op.kind === 'rename' || op.kind === 'edit')).toEqual([
        expect.objectContaining({
          kind: 'rename',
          docId: 'text',
          fromPath: 'README',
          toPath: 'README.md',
          pairedBy: 'inode',
        }),
      ]);
      expect(ops.filter((op) => op.kind === 'delete').map((op) => op.docId)).not.toContain('text');
    }
  });

  test('an extension-only rename whose unlink came in an earlier batch is a rename of that document', async () => {
    const ops = await detectRenames({
      batch: [add('note.mdx', BODY)],
      lookup: lookup({
        'note.md': {
          docId: 'note',
          relPath: 'note.md',
          inode: '10',
          contentHash: contentHash(BODY),
        },
      }),
      inodeOf: inodes({ [abs('note.mdx')]: '10' }),
      vacated: vacatedAt('note.md'),
    });

    expect(ops).toEqual([
      expect.objectContaining({
        kind: 'rename',
        docId: 'note',
        fromPath: 'note.md',
        toPath: 'note.mdx',
      }),
    ]);
  });

  test('a page renamed in one batch to the text document of the same cloud name is a rename of that document', async () => {
    const ops = await detectRenames({
      batch: [unlink('README.md'), add('README', BODY)],
      lookup: lookup({
        'README.md': {
          docId: 'README',
          relPath: 'README.md',
          inode: '10',
          contentHash: contentHash(BODY),
        },
      }),
      inodeOf: inodes({ [abs('README')]: '10' }),
    });

    expect(ops).toEqual([
      expect.objectContaining({
        kind: 'rename',
        docId: 'README',
        fromPath: 'README.md',
        toPath: 'README',
      }),
    ]);
  });

  test('a text document renamed to the page of the same cloud name is a rename of that document before its unlink arrives', async () => {
    const ops = await detectRenames({
      batch: [add('README.md', BODY)],
      lookup: lookup({
        README: { docId: 'README', relPath: 'README', inode: '10', contentHash: contentHash(BODY) },
      }),
      inodeOf: inodes({ [abs('README.md')]: '10' }),
      vacated: vacatedAt('README'),
    });

    expect(ops).toEqual([
      expect.objectContaining({
        kind: 'rename',
        docId: 'README',
        fromPath: 'README',
        toPath: 'README.md',
      }),
    ]);
  });

  test('among vacated mappings with the same bytes, the one with the same file name pairs', async () => {
    const identity = (relPath: string): PathIdentity => ({
      docId: relPath,
      relPath,
      inode: null,
      contentHash: contentHash(BODY),
    });
    const ops = await detectRenames({
      batch: [add('to/b.md', BODY)],
      lookup: lookup({ 'from/a.md': identity('from/a.md'), 'from/b.md': identity('from/b.md') }),
      inodeOf: inodes({ [abs('to/b.md')]: '30' }),
      vacated: vacatedAt('from/a.md', 'from/b.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({ fromPath: 'from/b.md', toPath: 'to/b.md' });
  });

  test('among vacated mappings that share no file name with the add, the first by path pairs', async () => {
    const identity = (relPath: string): PathIdentity => ({
      docId: relPath,
      relPath,
      inode: null,
      contentHash: contentHash(BODY),
    });
    const ops = await detectRenames({
      batch: [add('to/new.md', BODY)],
      lookup: lookup({ 'from/z.md': identity('from/z.md'), 'from/a.md': identity('from/a.md') }),
      inodeOf: inodes({ [abs('to/new.md')]: '30' }),
      vacated: vacatedAt('from/z.md', 'from/a.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({ fromPath: 'from/a.md', toPath: 'to/new.md' });
  });

  test('a mapping this batch already renamed is never paired a second time', async () => {
    const ops = await detectRenames({
      batch: [unlink('a.md'), add('b.md', BODY), add('c.md', BODY)],
      lookup: lookup({
        'a.md': { docId: 'doc-a', relPath: 'a.md', inode: '10', contentHash: contentHash(BODY) },
      }),
      inodeOf: inodes({ [abs('b.md')]: '10', [abs('c.md')]: '12' }),
      vacated: vacatedAt('a.md'),
    });

    expect(only(ops, 'rename')).toMatchObject({ docId: 'doc-a', toPath: 'b.md' });
    expect(only(ops, 'create')).toMatchObject({ toPath: 'c.md' });
  });
});

describe('detectRenames across Unicode normalisation spellings', () => {
  const NFC = 'caf\u00e9.md'.normalize('NFC');
  const NFD = NFC.normalize('NFD');
  const BODY = 'one document, two spellings\n';
  let dir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-rename-detect-fold-'));
    custody = CustodyStore.open(join(dir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function bindRecord(relPath: string, body: string, inode: FileId | null): IdentityLookup {
    custody.commitMapping({ workspaceId: 'ws', docId: 'doc-1' }, 1, {
      relPath,
      contentHash: contentHash(body),
      inode,
      size: null,
      mtimeMs: null,
    });
    return custodyLookup(custody, 'ws');
  }

  test('the two spellings are different strings', () => {
    expect(NFC).not.toBe(NFD);
    expect(NFC.normalize('NFC')).toBe(NFD.normalize('NFC'));
  });

  test('a normalisation-only re-spelling with unchanged bytes produces no operation', async () => {
    const ops = await detectRenames({
      batch: [add(NFC, BODY), unlink(NFD)],
      lookup: bindRecord(NFD, BODY, '10'),
      inodeOf: inodes({ [abs(NFC)]: '10' }),
    });

    expect(ops).toEqual([]);
  });

  test('a normalisation-only re-spelling with new bytes is an edit of the record, never a rename', async () => {
    const ops = await detectRenames({
      batch: [unlink(NFC), add(NFD, 'edited while re-spelled\n')],
      lookup: bindRecord(NFC, BODY, '10'),
      inodeOf: inodes({ [abs(NFD)]: '10' }),
    });

    expect(ops).toEqual([
      {
        kind: 'edit',
        docId: 'doc-1',
        relPath: NFC,
        contentHash: contentHash('edited while re-spelled\n'),
        content: 'edited while re-spelled\n',
      },
    ]);
  });

  test('an edit observed at the other spelling addresses the record by its stored spelling', async () => {
    const ops = await detectRenames({
      batch: [change(NFD, 'new body\n')],
      lookup: bindRecord(NFC, BODY, '10'),
      inodeOf: inodes({}),
    });

    expect(only(ops, 'edit')).toMatchObject({ docId: 'doc-1', relPath: NFC });
  });

  test('a delete observed at the other spelling deletes the record by its stored spelling', async () => {
    const ops = await detectRenames({
      batch: [unlink(NFD)],
      lookup: bindRecord(NFC, BODY, '10'),
      inodeOf: inodes({}),
    });

    expect(ops).toEqual([
      { kind: 'delete', docId: 'doc-1', fromPath: NFC, contentHash: contentHash(BODY) },
    ]);
  });

  test('a real rename observed at the other spelling renames from the stored spelling', async () => {
    const ops = await detectRenames({
      batch: [unlink(NFD), add('renamed.md', BODY)],
      lookup: bindRecord(NFC, BODY, '10'),
      inodeOf: inodes({ [abs('renamed.md')]: '10' }),
    });

    expect(only(ops, 'rename')).toMatchObject({
      docId: 'doc-1',
      fromPath: NFC,
      toPath: 'renamed.md',
      pairedBy: 'inode',
    });
  });
});
