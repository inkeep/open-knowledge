import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { cleanup } from '@testing-library/react';
import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { anchorFromHash, hashFromMirrorSource } from '@/lib/doc-hash';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { findAnchorTarget } from './anchor-target';
import { MirrorSource } from './components/MirrorSource';
import { toMarkdownTargetHashHref } from './internal-link-helpers';
import { showSoleDocument } from './page-list-cache';

let hideListedPage = () => {};

beforeEach(() => {
  hideListedPage = showSoleDocument('notes/p.md', storedDocumentPath('notes/p.md'));
});

afterEach(() => {
  cleanup();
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

function mount(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

describe('findAnchorTarget', () => {
  test('finds a heading by its exact id', () => {
    const root = mount('<h2 id="data-model-v2">Data model: v2</h2>');
    expect(findAnchorTarget(root, 'data-model-v2')?.textContent).toBe('Data model: v2');
  });

  test('finds a rendered Mirror Source block by its name', () => {
    const root = mount('');
    renderWithI18n(createElement(MirrorSource, { name: 'block-1' }, 'Mirrored'), {
      container: root,
    });
    expect(findAnchorTarget(root, 'block-1')?.textContent).toContain('Mirrored');
  });

  test('a Mirror link lands on its source block even where a heading has the same id', () => {
    const root = mount('');
    renderWithI18n(
      createElement(
        Fragment,
        null,
        createElement('h2', { id: 'plans' }, 'Plans'),
        createElement(MirrorSource, { name: 'plans' }, 'First source'),
        createElement(MirrorSource, { name: 'plans-1' }, 'Second source'),
        createElement('h2', { id: 'plans-1' }, 'Plans'),
      ),
      { container: root },
    );
    const mirrorLinkAnchor = (name: string) =>
      anchorFromHash(hashFromMirrorSource(storedDocumentPath('pricing.md'), name)) ?? '';

    expect(findAnchorTarget(root, mirrorLinkAnchor('plans'))?.textContent).toContain(
      'First source',
    );
    expect(findAnchorTarget(root, mirrorLinkAnchor('plans-1'))?.textContent).toContain(
      'Second source',
    );
    expect(findAnchorTarget(root, 'plans')?.tagName).toBe('H2');
    expect(findAnchorTarget(root, 'plans-1')?.tagName).toBe('H2');
  });

  test('a heading anchor that happens to start with `source:` still finds the heading', () => {
    const root = mount('<h2 id="source-notes">Source: notes</h2>');
    expect(findAnchorTarget(root, 'source: notes')?.textContent).toBe('Source: notes');
  });

  test('finds a Korean heading from an anchor written as decomposed jamo', () => {
    const root = mount('<h2 id="한국어">한국어</h2>');
    expect(findAnchorTarget(root, '한국어'.normalize('NFD'))?.textContent).toBe('한국어');
  });

  test('finds a heading from an anchor that spells its text instead of its slug', () => {
    const root = mount('<h2 id="data-model-v2">Data model: v2</h2><h2 id="ガラス">ガラス</h2>');
    expect(findAnchorTarget(root, 'Data model: v2')?.textContent).toBe('Data model: v2');
    expect(findAnchorTarget(root, 'ガラス'.normalize('NFD'))?.textContent).toBe('ガラス');
  });

  test('an exact id wins over a slug match, and a missing anchor finds nothing', () => {
    const root = mount('<h2 id="Notes">Exact</h2><h2 id="notes">Slugged</h2>');
    expect(findAnchorTarget(root, 'Notes')?.textContent).toBe('Exact');
    expect(findAnchorTarget(root, 'missing')).toBeNull();
    expect(findAnchorTarget(root, '!!!')).toBeNull();
  });
});
