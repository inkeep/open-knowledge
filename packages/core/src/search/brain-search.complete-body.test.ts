import { describe, expect, test } from 'vitest';
import {
  type BrainSearchDocument,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  searchBrainCorpus,
} from './brain-search.ts';

function page(path: string, title: string, content: string): BrainSearchDocument {
  return createBrainSearchDocument({ kind: 'page', path, title, content, modifiedTs: 1000 });
}

function ids(results: ReturnType<typeof searchBrainCorpus>): string[] {
  return results.map((r) => r.document.path);
}

describe('multi-word full-text relevance', () => {
  test.each([
    ['in copper enamel', 'Inkwell inventory', 'Use copper in the dark blue enamel.'],
    ['glaze casting', 'Glare records', 'Apply glaze before casting the mold.'],
  ])('prefers the matching body to a weak title for "%s"', (query, title, content) => {
    const notebook = page('notes', 'Workshop notes', content);
    const rival = page('card', title, 'A cabinet list.');
    const corpus = createBrainSearchCorpus([notebook, rival]);
    const results = searchBrainCorpus(corpus, query, { intent: 'full_text' });
    expect(ids(results)).toEqual([notebook.path, rival.path]);
  });

  test('finds the complete body match among many one-word headings', () => {
    const words = ['Glaze', 'Copper', 'Enamel'];
    const cards = Array.from({ length: 60 }, (_, i) => {
      const title = `${words[i % words.length]} register`;
      return page(`card-${i}`, title, `# ${title}\n\nAn inventory of supplies.`);
    });
    const notebook = page(
      'worksheet',
      'Workshop notes',
      'Copper oxides color the glaze and enamel.',
    );
    const corpus = createBrainSearchCorpus([...cards, notebook]);
    const results = searchBrainCorpus(corpus, 'glaze copper enamel', {
      intent: 'full_text',
      limit: 1,
    });
    expect(ids(results)).toEqual([notebook.path]);
  });

  test('keeps path order between complete body matches', () => {
    const passage = 'The glaze is weighed in a copper pan.';
    const first = page('a-sheet', 'First sheet', passage);
    const second = page('z-sheet', 'Last sheet', passage);
    const exact = page('glossary', 'Copper glaze', 'A glossary of workshop materials.');
    const partial = page(
      'register',
      'Glaze register',
      '# Glaze register\n\nInventory of supplies.',
    );
    const corpus = createBrainSearchCorpus([first, second, exact, partial]);
    const results = ids(searchBrainCorpus(corpus, 'copper glaze', { intent: 'full_text' }));
    expect(results.filter((path) => path === first.path || path === second.path)).toEqual([
      first.path,
      second.path,
    ]);
  });

  test('ranks a complete body match above partial titles', () => {
    const rivals = [
      page('card-a', 'Cobalt stickers', 'An inventory of blue decals.'),
      page('card-b', 'Kiln invoices', 'Receipts for the pottery club.'),
      page('card-c', 'Porosity badges', 'A list of souvenir pins.'),
    ];
    const notebook = page(
      'notebook',
      'Firing notebook',
      'Cobalt coatings go into the kiln to measure porosity after firing.',
    );
    const corpus = createBrainSearchCorpus([...rivals, notebook]);
    const results = searchBrainCorpus(corpus, 'cobalt kiln porosity', { intent: 'full_text' });
    expect(ids(results)[0]).toBe(notebook.path);
  });
});
