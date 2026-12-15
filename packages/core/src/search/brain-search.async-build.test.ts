import { expect, test } from 'vitest';
import {
  createBrainSearchCorpus,
  createBrainSearchCorpusAsync,
  createBrainSearchDocument,
  searchBrainCorpus,
  updateBrainSearchCorpus,
} from './brain-search.ts';

const documents = Array.from({ length: 300 }, (_, index) =>
  createBrainSearchDocument({
    kind: 'page',
    path: `notes/${index}`,
    title: `Note ${index}`,
    content: `${index % 7 === 0 ? 'observer bridge ' : ''}paragraph ${index} ${'filler '.repeat(index)}`,
    modifiedTs: index,
  }),
);

test('a chunked build yields to the event loop and ranks exactly like a synchronous build', async () => {
  let ticks = 0;
  const ticker = setInterval(() => {
    ticks++;
  }, 0);
  const chunked = await createBrainSearchCorpusAsync(documents);
  clearInterval(ticker);
  expect(ticks).toBeGreaterThan(0);
  const eager = createBrainSearchCorpus(documents);
  for (const query of ['observer bridge', 'paragraph 42', 'note 7', 'filler']) {
    expect(searchBrainCorpus(chunked, query, { limit: 50 })).toEqual(
      searchBrainCorpus(eager, query, { limit: 50 }),
    );
  }
});

test('a chunked build is a valid base for incremental updates', async () => {
  const chunked = await createBrainSearchCorpusAsync(documents);
  const next = [
    ...documents.slice(1),
    createBrainSearchDocument({ kind: 'page', path: 'zebra', content: 'zebra', modifiedTs: 1 }),
  ];
  const update = updateBrainSearchCorpus(chunked, next);
  expect(update.rebuilt).toBe(false);
  expect(
    searchBrainCorpus(update.corpus, 'zebra', { limit: 5 }).map((r) => r.document.path),
  ).toEqual(['zebra']);
});
