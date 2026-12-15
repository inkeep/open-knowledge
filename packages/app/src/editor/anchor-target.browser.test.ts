import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { anchorFromHash } from '@/lib/doc-hash';
import { findAnchorTarget } from './anchor-target';
import { toMarkdownTargetHashHref } from './internal-link-helpers';
import { showSoleDocument } from './page-list-cache';

let hideListedPage = () => {};

beforeEach(() => {
  hideListedPage = showSoleDocument('notes/p.md', storedDocumentPath('notes/p.md'));
});

afterEach(() => {
  hideListedPage();
  document.body.replaceChildren();
});

function mountHeading(id: string, text: string): HTMLElement {
  const heading = document.createElement('h2');
  heading.id = id;
  heading.textContent = text;
  document.body.append(heading);
  return heading;
}

function landingFor(href: string): HTMLElement | null {
  const target = classifyMarkdownHref(href, 'notes/index.md');
  if (target?.kind !== 'doc') throw new Error(`not a page link: ${href}`);
  const hash = toMarkdownTargetHashHref(target);
  if (hash === null) throw new Error(`no address for the listed page: ${href}`);
  return findAnchorTarget(document, anchorFromHash(hash) ?? '');
}

test('a markdown link with an encoded anchor lands on its heading, not the page top', () => {
  const heading = mountHeading('my-heading', 'My heading');
  expect(landingFor('./p.md#my%20heading')).toBe(heading);
});

test('a markdown link with a plain slug anchor still lands on its heading', () => {
  const heading = mountHeading('my-heading', 'My heading');
  expect(landingFor('./p.md#my-heading')).toBe(heading);
});
