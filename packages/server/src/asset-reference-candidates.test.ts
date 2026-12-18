import { LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { readAssetReferenceCandidates } from './asset-reference-candidates.ts';
import { corpusOf, head } from './brain-asset-reference.test-helper.ts';

describe('readAssetReferenceCandidates', () => {
  const manyAssets = Array.from({ length: 1_000 }, (_, index) => `img/asset-${index}.png`);

  test('large asset catalogs bound each read and deduplicate pages across batches', async () => {
    const corpus = corpusOf([
      head('first', '![[asset-0.png]]'),
      head('last', '![[asset-999.png]]'),
      head('both', '![[asset-0.png]] ![[asset-999.png]]'),
    ]);
    const found = await readAssetReferenceCandidates(corpus.documentCorpusReadService, manyAssets, {
      cap: 3,
    });

    expect(found === undefined ? [] : [...found.keys()].sort()).toEqual(['both', 'first', 'last']);
    expect(corpus.asked.every((needles) => needles.length <= 200)).toBe(true);
    expect(corpus.limits.every((limit) => limit === 3)).toBe(true);
  });

  test('the union of candidate batches obeys the page cap', async () => {
    const corpus = corpusOf([
      head('first', '![[asset-0.png]]'),
      head('last', '![[asset-999.png]]'),
    ]);

    await expect(
      readAssetReferenceCandidates(corpus.documentCorpusReadService, manyAssets, { cap: 1 }),
    ).resolves.toBeUndefined();
  });

  test('cancellation after a batch prevents subsequent reads', async () => {
    const corpus = corpusOf([head('first', '![[asset-0.png]]')]);
    const deadline = new AbortController();
    const reason = new Error('candidate search cancelled');
    const read = corpus.documentCorpusReadService.readStoredHeadsMentioning;
    const reader = {
      readStoredHeadsMentioning: async (...args: Parameters<typeof read>) => {
        const found = await read(...args);
        deadline.abort(reason);
        return found;
      },
    };

    await expect(
      readAssetReferenceCandidates(reader, manyAssets, { signal: deadline.signal }),
    ).rejects.toBe(reason);
    expect(corpus.asked).toHaveLength(1);
  });

  test('asks for the raw and the percent-encoded file name of every moved asset in one read', async () => {
    const corpus = corpusOf([
      head('encoded.md', '![x](../img/my%20logo.png)'),
      head('raw.md', '![[img/my logo.png]]'),
      head('other.md', '![y](/img/banner.png)'),
      head('unrelated.md', 'no links'),
    ]);
    const found = await readAssetReferenceCandidates(corpus.documentCorpusReadService, [
      'img/my logo.png',
      'img/banner.png',
    ]);
    if (found === undefined) throw new Error('read under the cap was past it');
    expect(corpus.asked).toEqual([['my logo.png', 'my%20logo.png', 'banner.png']]);
    expect([...found.keys()].sort()).toEqual(['encoded.md', 'other.md', 'raw.md']);
    expect(found.get(storedDocumentPath('encoded.md'))).toBe('![x](../img/my%20logo.png)');
  });

  test('finds pages that link a moved file by any spelling the editor or Markdown writes for its name', async () => {
    const corpus = corpusOf([
      head('editor.md', '<img src="/docs/page.assets/R%26D plan.png" />'),
      head('spaces.md', '![x](page.assets/R&D%20plan.png)'),
      head('percent.md', '<img src="/docs/page.assets/50%25 off.png" />'),
      head('hash.md', '<img src="/docs/page.assets/Take %232.png" />'),
      head('unrelated.md', 'no links'),
    ]);
    const found = await readAssetReferenceCandidates(corpus.documentCorpusReadService, [
      'docs/page.assets/R&D plan.png',
      'docs/page.assets/50% off.png',
      'docs/page.assets/Take #2.png',
    ]);
    if (found === undefined) throw new Error('read under the cap was past it');
    expect([...found.keys()].sort()).toEqual(['editor.md', 'hash.md', 'percent.md', 'spaces.md']);
  });

  test('no moved asset reads nothing', async () => {
    const corpus = corpusOf([head('a', '![x](/img/logo.png)')]);
    expect(await readAssetReferenceCandidates(corpus.documentCorpusReadService, [])).toEqual(
      new Map(),
    );
    expect(corpus.asked).toEqual([]);
  });

  test('bounds its read by the shared candidate page cap unless a cap is given', async () => {
    const corpus = corpusOf([head('a', '![x](/img/my logo.png)')]);
    await readAssetReferenceCandidates(corpus.documentCorpusReadService, ['img/my logo.png']);
    await readAssetReferenceCandidates(corpus.documentCorpusReadService, ['img/my logo.png'], {
      cap: 7,
    });
    expect(corpus.limits).toEqual([LINK_CANDIDATE_PAGE_CAP, 7]);
  });

  test('an aborted search rejects with the abort reason of its read', async () => {
    const corpus = corpusOf([head('a', '![x](../img/my logo.png)')]);
    const deadline = new AbortController();
    deadline.abort();

    await expect(
      readAssetReferenceCandidates(corpus.documentCorpusReadService, ['img/my logo.png'], {
        signal: deadline.signal,
      }),
    ).rejects.toBe(deadline.signal.reason);
    expect(corpus.asked).toEqual([['my logo.png', 'my%20logo.png']]);
  });

  test('more pages than the cap mentioning the moved name read as past the cap', async () => {
    const corpus = corpusOf([
      head('a', '![x](../img/my logo.png)'),
      head('b', '![x](../img/my logo.png)'),
      head('c', '![x](../img/my logo.png)'),
    ]);
    await expect(
      readAssetReferenceCandidates(corpus.documentCorpusReadService, ['img/my logo.png'], {
        cap: 2,
      }),
    ).resolves.toBeUndefined();
    expect(corpus.asked).toEqual([['my logo.png', 'my%20logo.png']]);
  });

  test('needles that each stay under the cap read as past it when the pages they find together exceed it', async () => {
    const corpus = corpusOf([
      head('raw-a', '![[img/my logo.png]]'),
      head('raw-b', '![[img/my logo.png]]'),
      head('encoded-a', '![x](../img/my%20logo.png)'),
      head('encoded-b', '![x](../img/my%20logo.png)'),
    ]);
    await expect(
      readAssetReferenceCandidates(corpus.documentCorpusReadService, ['img/my logo.png'], {
        cap: 3,
      }),
    ).resolves.toBeUndefined();
    expect(corpus.asked).toEqual([['my logo.png', 'my%20logo.png']]);
  });

  test('exactly the cap of distinct pages is allowed, counting a page found by two needles once', async () => {
    const corpus = corpusOf([
      head('raw', '![[img/my logo.png]]'),
      head('encoded', '![x](../img/my%20logo.png)'),
      head('both', '![[img/my logo.png]] and ![x](../img/my%20logo.png)'),
    ]);
    const found = await readAssetReferenceCandidates(
      corpus.documentCorpusReadService,
      ['img/my logo.png'],
      { cap: 3 },
    );
    if (found === undefined) throw new Error('read at the cap was past it');
    expect([...found].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['both', '![[img/my logo.png]] and ![x](../img/my%20logo.png)'],
      ['encoded', '![x](../img/my%20logo.png)'],
      ['raw', '![[img/my logo.png]]'],
    ]);
  });
});
