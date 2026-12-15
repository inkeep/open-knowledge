import { afterEach, describe, expect, test } from 'vitest';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { markdownLinkAddress, resolveMarkdownLink } from './markdown-link-destination';
import { __resetPageListCacheForTests, getPageListCache } from './page-list-cache';

afterEach(() => {
  __resetPageListCacheForTests();
});

function addressOf(href: string): string | null {
  const cache = getPageListCache();
  const destination = resolveMarkdownLink({ href, docName: 'notes/index', cache });
  if (destination === null || destination.kind === 'external' || destination.kind === 'section')
    throw new Error(`${href} is not an in-app link`);
  return markdownLinkAddress(destination, cache);
}

describe('the address of a Markdown link to a page that does not exist yet', () => {
  test.each([
    ['./plan.mdx', '#/notes/plan.mdx'],
    ['./plan.md#goals', '#/notes/plan.md#goals'],
    ['./plan', '#/notes/plan.md'],
  ])('%s keeps the path it names, at %s', (href, address) => {
    publishListedDocuments({ 'notes/index': 'notes/index.md' });

    expect(addressOf(href)).toBe(address);
  });
});

describe('the address of a Markdown link to a page the listing does not name yet', () => {
  test('is left out rather than guessed', () => {
    publishListedDocuments({ 'notes/index': 'notes/index.md' }, { pending: ['notes/renamed'] });

    expect(addressOf('./renamed.mdx')).toBe(null);
  });
});
