import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { inertExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { LinkCandidatesOverCapError } from '../../storage/document-corpus-read-service.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const PAGES = { 'docs/guide.md': '# Guide\n', 'index.md': '[guide](docs/guide.md)\n' };

function warningsOf(result: { structuredContent?: unknown }) {
  const { warnings = [] } = result.structuredContent as {
    warnings?: { code: string; detail: string }[];
  };
  return {
    codes: warnings.map((warning) => warning.code),
    detailOf: (code: string) => warnings.find((warning) => warning.code === code)?.detail,
    details: warnings.map((warning) => warning.detail).join(' '),
  };
}

test('exec mv of a page past the link cap commits the move, rewrites no link and says why', async () => {
  const rewrites: unknown[] = [];
  const exec = registeredExec(memoryStore(PAGES), inertExecCommit(), undefined, {
    tallyRenameReferences: async () => ({ reason: 'too_many_linking_documents', cap: 5_000 }),
    rewriteRenameReferences: async (...args) => {
      rewrites.push(args);
      return { rewritten: [], skipped: [] };
    },
  });

  const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [{ path: '/brain/docs/handbook.md', op: 'rename', from: '/brain/docs/guide.md' }],
  });
  expect(rewrites).toEqual([]);
  const { detailOf } = warningsOf(result);
  expect(detailOf('move_links_not_rewritten')).toBe(
    'The move landed, but links from other documents to the moved documents /brain/docs/guide.md, and the relative links inside them, were not rewritten: the move would need to update links in more than the limit of 5,000 documents. Fix the links listed in advisories, and grep for the old paths to find the documents linking them.',
  );
});

test('exec mv of a page whose linking pages hold too much text commits the move and names the text limit', async () => {
  const exec = registeredExec(memoryStore(PAGES), inertExecCommit(), undefined, {
    tallyRenameReferences: async () => ({ reason: 'too_much_linking_text', cap: 5_000 }),
    rewriteRenameReferences: async () => ({ rewritten: [], skipped: [] }),
  });

  const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

  const { detailOf } = warningsOf(result);
  expect(detailOf('move_links_not_rewritten')).toBe(
    'The move landed, but links from other documents to the moved documents /brain/docs/guide.md, and the relative links inside them, were not rewritten: the move would need to update links in documents holding more than the limit of 32 MiB of text. Fix the links listed in advisories, and grep for the old paths to find the documents linking them.',
  );
});

test.each(['unindexed-pages', 'link-index-incomplete'] as const)(
  'exec mv of a page whose linking pages cannot all be found yet (%s) is refused as retryable with nothing moved',
  async (counted) => {
    const rewrites: unknown[] = [];
    const store = memoryStore(PAGES);
    const exec = registeredExec(store, inertExecCommit(), undefined, {
      tallyRenameReferences: async () => {
        throw new LinkCandidatesOverCapError(counted, 5_000);
      },
      rewriteRenameReferences: async (...args) => {
        rewrites.push(args);
        return { rewritten: [], skipped: [] };
      },
    });

    const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      wrote: [],
      error: { code: 'links-not-ready', retryable: true },
    });
    expect((result.structuredContent as { error: { message: string } }).error.message).toContain(
      'Run the command again once indexing finishes, which takes longer the larger the brain or import.',
    );
    expect(rewrites).toEqual([]);
    expect((await exec.handler({ command: 'ls docs' })).structuredContent).toMatchObject({
      stdout: 'guide.md\n',
    });
  },
);

test.each([
  {
    outcome: 'failed for an unknown reason',
    notRewritten: { reason: 'failed', message: 'storage went away.' },
    message:
      'The move landed, but no links to the moved documents were rewritten because rewriting the links failed. Fix the links listed in advisories.',
  },
  {
    outcome: 'stopped on full storage',
    notRewritten: { reason: 'storage_full', message: 'no room' },
    message:
      'The move landed, but no links to the moved documents were rewritten because the brain has run out of storage space. Fix the links listed in advisories.',
  },
  {
    outcome: 'stopped on storage refusing the brain writes',
    notRewritten: { reason: 'storage_refused', message: 'fence moved' },
    message:
      'The move landed, but no links to the moved documents were rewritten because storage stopped accepting writes for the brain. Fix the links listed in advisories.',
  },
] as const)(
  'exec mv whose link rewrite $outcome keeps the move and says so in complete sentences',
  async ({ notRewritten, message }) => {
    const exec = registeredExec(memoryStore(PAGES), inertExecCommit(), undefined, {
      tallyRenameReferences: async () => undefined,
      rewriteRenameReferences: async () => ({ rewritten: [], skipped: [], notRewritten }),
    });

    const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

    expect(result.isError).toBeUndefined();
    const { detailOf, details } = warningsOf(result);
    expect(detailOf('move_link_rewrite_failed')).toBe(message);
    expect(details).not.toMatch(/index/i);
  },
);

test('exec mv whose link rewrite stopped partway counts the pages it did rewrite', async () => {
  const exec = registeredExec(memoryStore(PAGES), inertExecCommit(), undefined, {
    tallyRenameReferences: async () => undefined,
    rewriteRenameReferences: async () => ({
      rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }],
      skipped: [],
      notRewritten: { reason: 'storage_full', message: 'no room' },
    }),
  });

  const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

  expect(result.structuredContent).toMatchObject({
    wrote: [
      { path: '/brain/docs/handbook.md', op: 'rename', from: '/brain/docs/guide.md' },
      { path: '/brain/index.md', op: 'update' },
    ],
  });
  const { detailOf } = warningsOf(result);
  expect(detailOf('move_link_rewrite_failed')).toBe(
    'The move landed and links in one document were rewritten, but the rest were not because the brain has run out of storage space. Fix the links listed in advisories.',
  );
});

test('exec mv that skipped linking pages names each one with its reason', async () => {
  const exec = registeredExec(
    memoryStore({
      ...PAGES,
      'notes/busy.md': '[guide](../docs/guide.md)\n',
      'notes/broken.md': '[guide](../docs/guide.md)\n',
    }),
    inertExecCommit(),
    undefined,
    {
      tallyRenameReferences: async () => undefined,
      rewriteRenameReferences: async () => ({
        rewritten: [],
        skipped: [
          { documentPath: storedDocumentPath('index.md'), reason: 'unreadable' },
          { documentPath: storedDocumentPath('notes/busy.md'), reason: 'changing' },
          { documentPath: storedDocumentPath('notes/broken.md'), reason: 'rewrite_failed' },
        ],
      }),
    },
  );

  const result = await exec.handler({ command: 'mv docs/guide.md docs/handbook.md' });

  expect(result.isError).toBeUndefined();
  const { codes, detailOf, details } = warningsOf(result);
  expect(codes).not.toContain('move_link_rewrite_failed');
  expect(codes).not.toContain('move_links_not_rewritten');
  expect(detailOf('move_links_skipped')).toBe(
    "The move landed, but links to the moved documents were not rewritten in /brain/index.md because the document could not be read; /brain/notes/busy.md because the document kept changing while the move ran; /brain/notes/broken.md because updating the document's links failed. Fix those links by hand.",
  );
  expect(details).not.toMatch(/index(ing|ed)/i);
});

test('exec mv of only a link past the link cap names the old link path', async () => {
  const exec = registeredExec(
    memoryStore(PAGES, ['docs'], { links: { handbook: 'docs' } }),
    inertExecCommit(),
    undefined,
    {
      tallyRenameReferences: async () => ({ reason: 'too_many_linking_documents', cap: 5_000 }),
      rewriteRenameReferences: async () => ({ rewritten: [], skipped: [] }),
    },
    { docsThroughLink: () => ['guide'] },
  );

  const result = await exec.handler({ command: 'mv handbook manual' });

  const { detailOf } = warningsOf(result);
  expect(detailOf('move_links_not_rewritten')).toContain(
    'links from other documents to the moved documents /brain/handbook,',
  );
});
