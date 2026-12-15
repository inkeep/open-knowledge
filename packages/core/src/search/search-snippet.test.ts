import { describe, expect, test, vi } from 'vitest';
import { markdownToPlainText } from '../markdown/plain-text.ts';
import {
  SEARCH_EXCERPT_LENGTH,
  searchSnippet,
  searchSnippetFromExcerpt,
  searchSnippetTerm,
} from './search-snippet.ts';

vi.mock('../markdown/plain-text.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../markdown/plain-text.ts')>();
  return { ...actual, markdownToPlainText: vi.fn(actual.markdownToPlainText) };
});

describe('search snippets read as the page text', () => {
  test('frontmatter, headings, task boxes, emphasis and link targets are left out', () => {
    const markdown = [
      '---',
      'title: Cellar',
      'tags: [riesling]',
      '---',
      '',
      '## Tasting notes',
      '',
      '- [x] Decant the **Riesling** before the [cellar tour](https://example.com/tour)',
    ].join('\n');

    expect(searchSnippet(markdown, 'riesling')).toBe(
      'Tasting notes Decant the Riesling before the cellar tour',
    );
  });

  test('a wiki link reads as its text and an embed is left out', () => {
    expect(
      searchSnippet(
        'Pour the riesling, then read [[guides/release-process]] and [[cellar|the cellar page]]. ![[diagram.png]]',
        'riesling',
      ),
    ).toBe('Pour the riesling, then read guides/release-process and the cellar page.');
  });

  test('the text inside an HTML block stays in the preview', () => {
    expect(
      searchSnippet(
        '<details>\n<summary>Storage</summary>\nRiesling is stored cool.\n</details>',
        'riesling',
      ),
    ).toBe('Storage Riesling is stored cool.');
  });

  test('a long page is cut around the match and marked where it was cut', () => {
    const snippet = searchSnippet(`${'a '.repeat(400)}riesling ${'b '.repeat(400)}`, 'riesling');

    expect(snippet?.startsWith('…')).toBe(true);
    expect(snippet?.endsWith('…')).toBe(true);
    expect(snippet).toContain('riesling');
  });

  test('a term only the frontmatter holds previews the start of the page', () => {
    expect(
      searchSnippet(
        '---\ntags: [riesling]\n---\n\n# Estate\n\nA family estate on the lake.\n',
        'riesling',
      ),
    ).toBe('Estate A family estate on the lake.');
  });

  test('a page that does not hold the term has no preview', () => {
    expect(searchSnippet('# Estate\n\nA family estate on the lake.', 'riesling')).toBeUndefined();
    expect(searchSnippet('# Estate', undefined)).toBeUndefined();
  });

  test('only a bounded excerpt of a long page is converted', () => {
    const page = `${'Long notes. '.repeat(200_000)}riesling ${'More notes. '.repeat(200_000)}`;
    vi.mocked(markdownToPlainText).mockClear();

    expect(searchSnippet(page, 'riesling')).toContain('riesling');
    expect(vi.mocked(markdownToPlainText).mock.calls.map(([source]) => source.length)).toEqual([
      SEARCH_EXCERPT_LENGTH,
    ]);
  });

  test('an excerpt whose text lacks the term previews its own start', () => {
    expect(
      searchSnippetFromExcerpt('See [the notes](https://example.com/riesling).', 'riesling'),
    ).toBe('See the notes.');
    expect(searchSnippetFromExcerpt('  \n ', 'riesling')).toBeUndefined();
  });

  test('the term is the first word of the query, without a page extension', () => {
    expect(searchSnippetTerm('  Riesling Notes.md ')).toBe('riesling');
    expect(searchSnippetTerm('c++')).toBe('c');
    expect(searchSnippetTerm('***')).toBe('***');
    expect(searchSnippetTerm('   ')).toBeUndefined();
  });
});
