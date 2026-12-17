import { afterEach, describe, expect, test } from 'vitest';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { markdownLinkAddress, resolveMarkdownLink } from './markdown-link-destination';
import { __resetPageListCacheForTests, getPageListCache } from './page-list-cache';

afterEach(() => {
  __resetPageListCacheForTests();
});

function addressOf(href: string): string | null {
  const cache = getPageListCache();
  const destination = resolveMarkdownLink({ href, documentPath: 'notes/index.md', cache });
  if (destination === null || destination.kind === 'external' || destination.kind === 'section')
    throw new Error(`${href} is not an in-app link`);
  return markdownLinkAddress(destination, cache);
}

describe('the address of a Markdown link to a page that does not exist yet', () => {
  test.each([
    ['./plan.mdx', '#/notes/plan.mdx'],
    ['./plan.md#goals', '#/notes/plan.md#goals'],
    ['./plan', '#/notes/plan.md'],
    ['./plan.mdx', '#/notes/plan.mdx'],
  ])('%s keeps the path it names, at %s', (href, address) => {
    publishListedDocuments(['notes/index.md']);

    expect(addressOf(href)).toBe(address);
  });
});
