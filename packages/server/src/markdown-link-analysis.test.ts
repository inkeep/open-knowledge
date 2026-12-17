import { expect, test } from 'vitest';
import {
  extractExternalWikiLinksFromMarkdown,
  extractMarkdownHrefOccurrencesFromMarkdown,
  extractMarkdownLinkOccurrences,
  extractWikiLinksFromMarkdown,
} from './markdown-link-analysis.ts';

test('keeps every reference link in page order across many paragraphs', () => {
  const paragraph = `${'[a] [b] '.repeat(500)}\n\n`;
  const markdown = `${paragraph.repeat(131)}[a]: first.md\n[b]: second.md\n`;
  const links = extractMarkdownHrefOccurrencesFromMarkdown(markdown, 0, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, i) => ({
      href: i % 2 === 0 ? 'first.md' : 'second.md',
      snippet: null,
      line: 2 * Math.floor(i / 1000),
      column: 4 * (i % 1000),
    })),
  );
});

test('keeps every wiki link in order on a single long line', () => {
  const links = extractWikiLinksFromMarkdown('[[a]][[b]]'.repeat(65_500), '', 0, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, column) => ({
      rawWikiTarget: undefined,
      target: column % 2 === 0 ? 'a' : 'b',
      anchor: null,
      snippet: null,
      line: 0,
      column,
    })),
  );
});

test('keeps every inline link in order on a single long line', () => {
  const markdown = '[a](mailto:a@example.com)[b](mailto:b@example.com)'.repeat(65_500);
  const { hrefs, externals } = extractMarkdownLinkOccurrences(markdown, 'page.md', 0, 'none');
  const urls = Array.from({ length: 131_000 }, (_, i) =>
    i % 2 === 0 ? 'mailto:a@example.com' : 'mailto:b@example.com',
  );
  expect(hrefs).toStrictEqual(
    urls.map((href, column) => ({ href, snippet: null, line: 0, column })),
  );
  expect(externals).toStrictEqual(
    urls.map((url, i) => ({ url, label: i % 2 === 0 ? 'a' : 'b', snippet: null })),
  );
});

test('keeps every external wiki link in order on a single long line', () => {
  const markdown = '[[mailto:a@example.com]][[mailto:b@example.com]]'.repeat(65_500);
  const links = extractExternalWikiLinksFromMarkdown(markdown, 'none');
  expect(links).toStrictEqual(
    Array.from({ length: 131_000 }, (_, i) => {
      const url = i % 2 === 0 ? 'mailto:a@example.com' : 'mailto:b@example.com';
      return { url, label: url, snippet: null };
    }),
  );
});
