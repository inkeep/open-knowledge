import { describe, expect, test } from 'vitest';
import {
  createBrainSearchCorpus,
  createBrainSearchCorpusAsync,
  createBrainSearchDocument,
  searchBrainCorpus,
  updateBrainSearchCorpus,
} from './brain-search.ts';

const blob = "Kq7-Zx_P'4".repeat(64_000);

const blobPage = createBrainSearchDocument({
  kind: 'page',
  path: 'notes/dump.md',
  title: 'Dump',
  content: `heron sighting ${blob} kestrel`,
  modifiedTs: 1,
});

const otherPage = createBrainSearchDocument({
  kind: 'page',
  path: 'notes/birds.md',
  title: 'Birds',
  content: 'a heron by the river',
  modifiedTs: 2,
});

function paths(corpus: ReturnType<typeof createBrainSearchCorpus>, query: string): string[] {
  return searchBrainCorpus(corpus, query, { intent: 'full_text', limit: 10 })
    .map((result) => result.document.path)
    .sort();
}

describe('a page holding a word hundreds of thousands of characters long', () => {
  test.each([
    ['synchronous', async () => createBrainSearchCorpus([blobPage, otherPage])],
    ['chunked', () => createBrainSearchCorpusAsync([blobPage, otherPage])],
  ])('a %s build indexes every page', async (_, build) => {
    const corpus = await build();
    expect(paths(corpus, 'heron')).toEqual(['notes/birds.md', 'notes/dump.md']);
    expect(paths(corpus, 'kestrel')).toEqual(['notes/dump.md']);
  });

  test('an incremental update admits the page without a rebuild', () => {
    const base = createBrainSearchCorpus([otherPage]);
    const update = updateBrainSearchCorpus(base, [otherPage, blobPage]);
    expect(update.rebuilt).toBe(false);
    expect(paths(update.corpus, 'kestrel')).toEqual(['notes/dump.md']);
  });

  test('the word stays findable by its opening characters and by itself', () => {
    const corpus = createBrainSearchCorpus([blobPage, otherPage]);
    expect(paths(corpus, blob.slice(0, 40))).toEqual(['notes/dump.md']);
    expect(paths(corpus, blob)).toEqual(['notes/dump.md']);
  });

  test('a long word in a script Orama splits on is compared on its first 255 characters', () => {
    const word = 'абвгдежзий'.repeat(60_000);
    const corpus = createBrainSearchCorpus([
      createBrainSearchDocument({ kind: 'page', path: 'notes/cyrillic.md', content: word }),
      otherPage,
    ]);
    expect(paths(corpus, word)).toEqual(['notes/cyrillic.md']);
    expect(paths(corpus, `${word.slice(0, 255)}яяяяяя`)).toEqual(['notes/cyrillic.md']);
  });
});
