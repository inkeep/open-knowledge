import type { Document } from '@hocuspocus/server';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  head,
  liveDocument,
  corpusOf as storedCorpusOf,
} from './brain-asset-reference.test-helper.ts';
import {
  AssetRenameTooManyReferencesError,
  collectAssetReferenceRewrites,
  collectNamedAssetReferenceRewrites,
  openAssetReferenceRewrites,
  openNamedAssetReferenceRewrites,
  previewAssetReferenceRewrites,
} from './brain-asset-reference-rewrite.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { parseDocId } from './storage/doc-id.ts';
import { LinkCandidatesOverCapError } from './storage/document-corpus-read-service.ts';
import type { DocName } from './storage/providers.ts';

const docExtensions = createDocExtensions();

const mapping = [{ fromPath: 'notes/beach.png', toPath: 'notes/dusk.png' }];

function assetCatalog(paths: readonly string[] = ['notes/beach.png', 'notes/my beach.png']) {
  return {
    folderGraph: () => [
      {
        path: '',
        childFolders: [],
        docs: [],
        assets: paths.map((path) => ({
          path,
          ext: '.png',
          byteLength: 1,
          updatedAt: 0,
          contentModifiedAt: 0,
        })),
      },
    ],
  };
}

function corpusOf(...args: Parameters<typeof storedCorpusOf>) {
  return { ...storedCorpusOf(...args), docExtensions, docRegistry: assetCatalog() };
}

describe('collectAssetReferenceRewrites', () => {
  test('folder-sync previews preserve the original wiki asset winner and project file-block target', async () => {
    const content =
      '![[pic.png|Hero]]\n<WikiEmbedFile src="../../local/pic.png" target="assets/pic.png" />\n';
    const preview = await previewAssetReferenceRewrites(
      {
        ...corpusOf([head('notes/deep/page', content), head('local/page', '![[pic.png|Local]]\n')]),
        docRegistry: assetCatalog(['assets/pic.png', 'local/pic.png', 'local/final.png']),
      },
      { fromPath: 'assets/pic.png', toPath: 'zarchive/final.png' },
      LINK_CANDIDATE_PAGE_CAP,
    );
    expect(preview.candidates).toEqual(['notes/deep/page']);
    expect(preview.rewrite(content, 'notes/deep/page')).toMatchObject({
      markdown:
        '![[zarchive/final.png|Hero]]\n<WikiEmbedFile src="../../local/pic.png" target="zarchive/final.png" />\n',
      rewrites: 2,
    });
    expect(preview.rewrite('![[pic.png|Local]]\n', 'local/page')).toMatchObject({
      markdown: '![[pic.png|Local]]\n',
      rewrites: 0,
    });
  });

  test.each(['assets/final.png', 'archive/pic.png'])(
    'nested wiki references follow %s using the complete file catalog',
    async (toPath) => {
      const corpus = corpusOf([
        head(
          'notes/deep/page',
          '![[pic.png|Hero]]\n![[assets/pic.png]]\n<WikiEmbedFile src="../../assets/pic.png" target="assets/pic.png" />\n',
        ),
        head('local/page', '![[pic.png|Local]]\n'),
      ]);
      const pending = await collectAssetReferenceRewrites(
        {
          ...corpus,
          docRegistry: {
            folderGraph: () => [
              {
                path: '',
                childFolders: [],
                docs: [],
                assets: ['assets/pic.png', 'local/pic.png'].map((path) => ({
                  path,
                  ext: '.png',
                  byteLength: 1,
                  updatedAt: 0,
                  contentModifiedAt: 0,
                })),
              },
            ],
          },
        },
        [{ fromPath: 'assets/pic.png', toPath }],
      );
      expect(pending.map(({ docName }) => docName)).toEqual(['notes/deep/page']);
      expect(pending[0].markdown).toContain(`![[${toPath}]]`);
      expect(pending[0].markdown).toContain(`target="${toPath}"`);
      expect(pending[0].markdown).toContain(`src="../../${toPath}"`);
    },
  );

  test('an embed that names a code file nearer the page stays when a stored file of that name moves', async () => {
    const pending = await collectAssetReferenceRewrites(
      {
        docExtensions,
        ...storedCorpusOf([
          head('local/page', '![[data.json]]\n'),
          head('notes/page', '![[assets/data.json]]\n'),
        ]),
        docRegistry: {
          ...assetCatalog(['assets/data.json']),
          catalogSnapshot: () => [
            {
              id: parseDocId('local-data'),
              name: 'local/data.json' as DocName,
              suffix: '',
              canonicalPath: 'local/data.json',
            },
          ],
        },
      },
      [{ fromPath: 'assets/data.json', toPath: 'assets/rows.json' }],
    );
    expect(pending.map(({ docName, markdown }) => ({ docName, markdown }))).toEqual([
      { docName: 'notes/page', markdown: '![[assets/rows.json]]\n' },
    ]);
  });

  test('asks the corpus for the basename so every link form of the path is a candidate', async () => {
    const corpus = corpusOf([
      head('a', '![x](/notes/beach.png)'),
      head('notes/b', '![x](beach.png)'),
      head('other/c', '![x](../notes/beach.png)'),
      head('d', 'no links'),
    ]);
    const pending = await collectAssetReferenceRewrites(corpus, mapping);
    expect(corpus.asked).toEqual([['beach.png']]);
    expect(pending.map((entry) => entry.docName)).toEqual(['a', 'notes/b', 'other/c']);
  });

  test('a candidate the engine does not rewrite is dropped, so over-matching costs nothing', async () => {
    const corpus = corpusOf([
      head('mentions', 'the file beach.png is discussed but never linked'),
      head('links', '![x](/notes/beach.png)'),
    ]);
    const pending = await collectAssetReferenceRewrites(corpus, mapping);
    expect(pending.map((entry) => entry.docName)).toEqual(['links']);
  });

  test('refuses above the ceiling with the count and the ceiling attached', async () => {
    const heads = Array.from({ length: ASSET_RENAME_REFERENCE_CEILING + 1 }, (_, index) =>
      head(`doc-${String(index).padStart(4, '0')}`, '![x](/notes/beach.png)'),
    );
    await expect(collectAssetReferenceRewrites(corpusOf(heads), mapping)).rejects.toThrow(
      AssetRenameTooManyReferencesError,
    );
    await expect(collectAssetReferenceRewrites(corpusOf(heads), mapping)).rejects.toMatchObject({
      referencingDocs: ASSET_RENAME_REFERENCE_CEILING + 1,
      ceiling: ASSET_RENAME_REFERENCE_CEILING,
    });
  });

  test('exactly at the ceiling is allowed', async () => {
    const heads = Array.from({ length: ASSET_RENAME_REFERENCE_CEILING }, (_, index) =>
      head(`doc-${index}`, '![x](/notes/beach.png)'),
    );
    const pending = await collectAssetReferenceRewrites(corpusOf(heads), mapping);
    expect(pending).toHaveLength(ASSET_RENAME_REFERENCE_CEILING);
  });

  test('refuses a move whose stored candidates exceed the cap before consulting resident documents', async () => {
    const corpus = corpusOf([
      head('a', '![x](/notes/beach.png)'),
      head('b', '![x](/notes/beach.png)'),
      head('c', '![x](/notes/beach.png)'),
    ]);
    const overlay = {
      [Symbol.iterator]: () => {
        throw new Error('resident documents were consulted');
      },
    };
    await expect(
      collectAssetReferenceRewrites(
        { ...corpus, hocuspocus: { documents: overlay as never } },
        mapping,
        2,
      ),
    ).rejects.toThrow(LinkCandidatesOverCapError);
  });

  test('a move mentioned in more pages than the default cap is refused with the 5,000-page limit named', async () => {
    const heads = Array.from({ length: LINK_CANDIDATE_PAGE_CAP + 1 }, (_, index) =>
      head(`doc-${index}`, 'the file beach.png is discussed'),
    );
    const refused = collectAssetReferenceRewrites(corpusOf(heads), mapping);
    await expect(refused).rejects.toThrow(
      'Nothing was renamed: a rename checks at most 5,000 documents for links to update, and more than 5,000 documents, or documents holding more than 32 MiB of text, mention the moved files.',
    );
    await expect(refused).rejects.toMatchObject({ retryable: false });
  });

  test('a move whose mention count is over the cap only because of pages not yet indexed is refused as retryable', async () => {
    const corpus = {
      hocuspocus: { documents: new Map() },
      documentCorpusReadService: {
        readStoredHeadsMentioning: async () =>
          ({ truncated: true, unindexedCounted: true }) as const,
      },
    };
    const refused = collectAssetReferenceRewrites(corpus as never, mapping);
    await expect(refused).rejects.toThrow(
      'Nothing was renamed: recently changed or imported documents are still being indexed, so not every document that may link to them can be checked yet. Try again once indexing finishes, which takes longer the larger the brain or import.',
    );
    await expect(refused).rejects.toMatchObject({ retryable: true });
  });

  test('an empty mapping list reads nothing', async () => {
    const corpus = corpusOf([head('a', '![x](/notes/beach.png)')]);
    expect(await collectAssetReferenceRewrites(corpus, [])).toEqual([]);
    expect(corpus.asked).toEqual([]);
  });

  test('a document whose only reference is its cover is collected with the cover rewritten', async () => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([head('trip', '---\ncover: /notes/beach.png\n---\n# Trip\n')]),
      mapping,
    );
    expect(pending.map((entry) => [entry.docName, entry.markdown, entry.rewrites])).toEqual([
      ['trip', '---\ncover: /notes/dusk.png\n---\n# Trip\n', 1],
    ]);
  });

  test('a body link and a cover in one document are both rewritten', async () => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([head('notes/trip', '---\nbanner: "notes/beach.png"\n---\n![x](beach.png)\n')]),
      mapping,
    );
    expect(pending.map((entry) => [entry.docName, entry.markdown, entry.rewrites])).toEqual([
      ['notes/trip', '---\nbanner: "notes/dusk.png"\n---\n![x](dusk.png)\n', 2],
    ]);
  });

  test('a page that links the asset only by its percent-encoded name is still rewritten', async () => {
    const corpus = corpusOf([
      head('encoded', '![x](/notes/my%20beach.png)'),
      head('raw', '![[notes/my beach.png]]'),
    ]);
    const pending = await collectAssetReferenceRewrites(corpus, [
      { fromPath: 'notes/my beach.png', toPath: 'notes/dusk.png' },
    ]);
    expect(pending.map((entry) => [entry.docName, entry.markdown])).toEqual([
      ['encoded', '![x](/notes/dusk.png)'],
      ['raw', '![[notes/dusk.png]]'],
    ]);
  });

  test.each([
    ['an NFC link to a file stored decomposed', 'Noël.png', '![a](Noël.png)'],
    ['a decomposed link to a file stored NFC', 'Noël.png', '![a](Noël.png)'],
    ['a percent-encoded link', 'Noël famille.png', '![a](No%C3%ABl%20famille.png)'],
    ['a link spelled as a name that mixes both forms', 'Résumé.png', '![a](<Résumé.png>)'],
  ])('finds a stored page whose only link is %s', async (_case, name, link) => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([head('photos/page', `${link}\n`)]),
      [{ fromPath: `photos/${name}`, toPath: 'photos/renamed.png' }],
    );
    expect(pending.map((entry) => [entry.docName, entry.rewrites])).toEqual([['photos/page', 1]]);
  });

  test('a resident document is judged by its live text, not by a mirror that has not caught up', async () => {
    const corpus = corpusOf(
      [head('stale-link', '![x](/notes/beach.png)'), head('mirror-only', '![x](/notes/beach.png)')],
      {
        'stale-link': 'the link was deleted a second ago',
        'fresh-link': 'just typed ![x](/notes/beach.png)',
        __system__: '![x](/notes/beach.png)',
      },
    );
    const pending = await collectAssetReferenceRewrites(corpus, mapping);
    expect(pending.map((entry) => [entry.docName, entry.markdown])).toEqual([
      ['fresh-link', 'just typed ![x](/notes/dusk.png)'],
      ['mirror-only', '![x](/notes/dusk.png)'],
    ]);
  });
});

describe('openAssetReferenceRewrites', () => {
  test('rewrites the opened live document so a lagging mirror cannot revert newer edits', async () => {
    const pending = await collectAssetReferenceRewrites(
      corpusOf([
        head('lagging', '![x](/notes/beach.png)'),
        head('unlinked-since', '![x](/notes/beach.png)'),
      ]),
      mapping,
    );
    const documents: Record<string, Document> = {
      lagging: liveDocument('![x](/notes/beach.png) and a newer sentence'),
      'unlinked-since': liveDocument('no link any more'),
    };
    const opened = await openAssetReferenceRewrites(
      {
        sessionManager: {
          getSession: async (name: string) => ({ dc: { document: documents[name] } }),
        } as never,
      },
      pending,
      'session-key',
    );
    expect(opened.entries.map((entry) => [entry.docName, entry.markdown])).toEqual([
      ['lagging', '![x](/notes/dusk.png) and a newer sentence'],
    ]);
    expect(opened.sessions).toHaveLength(1);
  });
});

function readerOf(contents: Readonly<Record<string, string>>) {
  const read: string[] = [];
  return {
    read,
    docRegistry: assetCatalog(),
    documentReadService: {
      readDoc: async (name: string) => {
        read.push(name);
        return Object.hasOwn(contents, name)
          ? { ok: true as const, content: contents[name], docExt: '.md', lifecycle: null }
          : { ok: false as const, reason: 'not-found' as const };
      },
    } as never,
  };
}

describe('collectNamedAssetReferenceRewrites', () => {
  test.each([true, false])(
    'repairs wiki references after an external move, destination indexed: %s',
    async (destinationIndexed) => {
      const reader = {
        ...readerOf({
          'notes/deep/page':
            '![[pic.png]]\n![[assets/pic.png]]\n<WikiEmbedFile src="/assets/pic.png" target="assets/pic.png" />\n',
          'local/page': '![[pic.png]]\n',
        }),
        docRegistry: assetCatalog([
          ...(destinationIndexed ? ['assets/final.png'] : []),
          'local/pic.png',
        ]),
      };
      const collected = await collectNamedAssetReferenceRewrites(
        reader,
        { fromPath: 'assets/pic.png', toPath: 'assets/final.png' },
        ['notes/deep/page', 'local/page'],
      );
      expect(
        collected.pending.map(({ docName, markdown, rewrites }) => ({
          docName,
          markdown,
          rewrites,
        })),
      ).toEqual([
        {
          docName: 'notes/deep/page',
          markdown:
            '![[final.png]]\n![[assets/final.png]]\n<WikiEmbedFile src="/assets/final.png" target="assets/final.png" />\n',
          rewrites: 4,
        },
      ]);
      expect(collected.skipped).toEqual([{ docName: 'local/page', reason: 'not_linked' }]);
    },
  );

  test('reads only the named documents, once each, and says why each one it will not rewrite is skipped', async () => {
    const reader = readerOf({
      trip: '---\ncover: /notes/beach.png\n---\n![x](/notes/beach.png)\n',
      'notes/day': '![x](beach.png)',
      'other/day': '![x](beach.png)',
      unnamed: '![x](/notes/beach.png)',
    });
    const collected = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      'trip',
      'other/day',
      'missing',
      'notes/day',
      'trip',
    ]);
    expect(reader.read).toEqual(['missing', 'notes/day', 'other/day', 'trip']);
    expect(
      collected.pending.map((entry) => [entry.docName, entry.markdown, entry.rewrites]),
    ).toEqual([
      ['notes/day', '![x](dusk.png)', 1],
      ['trip', '---\ncover: /notes/dusk.png\n---\n![x](/notes/dusk.png)\n', 2],
    ]);
    expect(collected.skipped).toEqual([
      { docName: 'missing', reason: 'not_found' },
      { docName: 'other/day', reason: 'not_linked' },
    ]);
  });

  test('says a named document already links the destination when it links it instead of the source', async () => {
    const reader = readerOf({
      'notes/fixed': '![x](dusk.png)',
      'notes/cover': '---\ncover: /notes/dusk.png\n---\nbody\n',
      'other/day': '![x](dusk.png)',
    });
    const collected = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      'notes/fixed',
      'notes/cover',
      'other/day',
    ]);
    expect(collected.pending).toEqual([]);
    expect(collected.skipped).toEqual([
      { docName: 'notes/cover', reason: 'already_linked' },
      { docName: 'notes/fixed', reason: 'already_linked' },
      { docName: 'other/day', reason: 'not_linked' },
    ]);
  });
});

describe('openNamedAssetReferenceRewrites', () => {
  test('skips a document unlinked since collection and opens the rest', async () => {
    const reader = readerOf({
      fine: '![x](/notes/beach.png)',
      'unlinked-since': '![x](/notes/beach.png)',
      'fixed-since': '![x](/notes/beach.png)',
    });
    const { pending } = await collectNamedAssetReferenceRewrites(reader, mapping[0], [
      'fine',
      'unlinked-since',
      'fixed-since',
    ]);
    const documents: Record<string, Document> = {
      fine: liveDocument('![x](/notes/beach.png) edited'),
      'unlinked-since': liveDocument('no link any more'),
      'fixed-since': liveDocument('![x](/notes/dusk.png)'),
    };
    const opened = await openNamedAssetReferenceRewrites(
      {
        sessionManager: {
          getSession: async (name: string) => ({ dc: { document: documents[name] } }),
        } as never,
      },
      pending,
      'session-key',
    );
    expect(opened.entries.map((entry) => [entry.docName, entry.markdown])).toEqual([
      ['fine', '![x](/notes/dusk.png) edited'],
    ]);
    expect(opened.sessions).toHaveLength(1);
    expect(opened.skipped).toEqual([
      { docName: 'fixed-since', reason: 'already_linked' },
      { docName: 'unlinked-since', reason: 'not_linked' },
    ]);
  });
});
