import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  type BrainSearchDocument,
  type BrainSearchOptions,
  createBrainSearchCorpus,
  searchBrainCorpus,
} from './brain-search.ts';

interface FixtureCase {
  query: string;
  options: BrainSearchOptions;
  expected: Array<{ id: string; score: number; signals: Record<string, number> }>;
}
interface Fixture {
  documents: BrainSearchDocument[];
  cases: FixtureCase[];
}

const fixture = JSON.parse(
  readFileSync(new URL('./brain-search.baseline.fixture.json', import.meta.url), 'utf-8'),
) as Fixture;

describe('lexical ranking matches the recorded baseline', () => {
  const corpus = createBrainSearchCorpus(fixture.documents);

  test('fixture is non-trivial', () => {
    expect(fixture.cases.length).toBeGreaterThan(5);
    expect(fixture.documents.length).toBeGreaterThan(5);
  });

  for (const [i, c] of fixture.cases.entries()) {
    test(`case ${i}: "${c.query}" ${JSON.stringify(c.options)} is byte-identical`, () => {
      const actual = searchBrainCorpus(corpus, c.query, c.options).map((r) => ({
        id: r.document.id,
        score: r.score,
        signals: r.signals,
      }));
      expect(actual).toEqual(c.expected);
    });
  }
});
