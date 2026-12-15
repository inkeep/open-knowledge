import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, type RenderResult, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { OutlinePanel } from '@/components/OutlinePanel';
import { PageListProvider } from '@/components/PageListContext';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { queryClient } from '@/lib/data/query-client';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from './api-routes.test-helper';
import { renderWithI18n } from './render-with-i18n.test-helper';

type TestDocumentPath = 'alpha.md' | 'beta.md';

const FIRST_RENDER_TIMEOUT_MS = 5_000;

const FRESH_HEADINGS: HeadingEntry[] = [
  { level: 1, text: 'Fresh destination', slug: 'fresh-destination' },
  { level: 2, text: 'New section', slug: 'new-section' },
];

type FakeProvider = { document: Y.Doc; isSynced: true; on: () => void; off: () => void };

let providers: Record<TestDocumentPath, FakeProvider>;
let selection: { activeDocName: TestDocumentPath; activeProvider: FakeProvider };

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => selection,
  useOptionalDocumentContext: () => selection,
}));

function syncedProvider(): FakeProvider {
  return { document: new Y.Doc(), isSynced: true, on: () => {}, off: () => {} };
}

function outlineTree(path: TestDocumentPath) {
  return (
    <PageListProvider>
      <OutlinePanel docName={path} isSourceMode={false} />
    </PageListProvider>
  );
}

function outlineResult(view: RenderResult) {
  const outline = view.queryByRole('navigation', { name: 'Document outline' });
  return {
    headings:
      outline === null
        ? []
        : within(outline)
            .queryAllByRole('button', { name: /^(?!Copy link to )/ })
            .map((button) => button.textContent),
    count: view.container.querySelector('[data-slot="panel-count"]')?.textContent,
    empty: view.queryByText('No headings yet.') !== null,
  };
}

function selectDocument(view: RenderResult, path: TestDocumentPath): void {
  selection = { activeDocName: path, activeProvider: providers[path] };
  view.rerender(outlineTree(path));
}

async function replaceHeadings(headings: HeadingEntry[]): Promise<void> {
  const doc = providers['alpha.md'].document;
  const source = doc.getText('source');
  await act(async () => {
    doc.transact(() => {
      source.delete(0, source.length);
      source.insert(
        0,
        headings.map((heading) => `${'#'.repeat(heading.level)} ${heading.text}`).join('\n\n') ||
          'A document without headings.',
      );
    });
  });
}

async function renderThenSelectOtherDocument(): Promise<RenderResult> {
  const view = renderWithI18n(outlineTree('alpha.md'));
  await expect
    .poll(() => outlineResult(view), { timeout: FIRST_RENDER_TIMEOUT_MS })
    .toEqual({
      headings: ['Alpha launch', 'Beta section', 'Gamma detail'],
      count: '3',
      empty: false,
    });
  selectDocument(view, 'beta.md');
  await expect
    .poll(() => outlineResult(view))
    .toEqual({
      headings: ['Other document'],
      count: '1',
      empty: false,
    });
  return view;
}

describe('OutlinePanel document freshness', () => {
  beforeEach(() => {
    __resetPageListCacheForTests();
    providers = { 'alpha.md': syncedProvider(), 'beta.md': syncedProvider() };
    providers['alpha.md'].document
      .getText('source')
      .insert(0, '# Alpha launch\n\n## Beta section\n\n### Gamma detail');
    providers['beta.md'].document.getText('source').insert(0, '# Other document');
    selection = { activeDocName: 'alpha.md', activeProvider: providers['alpha.md'] };
    stubApiRoutes({
      '/v1/brains/local/files': () =>
        Response.json(
          filePage(
            ['alpha.md', 'beta.md'].map((path) =>
              documentItem(path, {
                size: 1,
                updatedAt: '2026-10-11T00:00:00.000Z',
              }),
            ),
          ),
        ),
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    providers['alpha.md'].document.destroy();
    providers['beta.md'].document.destroy();
    vi.unstubAllGlobals();
  });

  test('refreshes headings and count after an inactive document is selected again', async () => {
    const view = await renderThenSelectOtherDocument();
    await replaceHeadings(FRESH_HEADINGS);
    selectDocument(view, 'alpha.md');

    await expect
      .poll(() => outlineResult(view))
      .toEqual({
        headings: ['Fresh destination', 'New section'],
        count: '2',
        empty: false,
      });
  });

  test('shows the empty state after all headings are removed from an inactive document', async () => {
    const view = await renderThenSelectOtherDocument();
    await replaceHeadings([]);
    selectDocument(view, 'alpha.md');

    await expect
      .poll(() => outlineResult(view))
      .toEqual({
        headings: [],
        count: '0',
        empty: true,
      });
  });

  test('refreshes headings and count when the active document is edited', async () => {
    const view = renderWithI18n(outlineTree('alpha.md'));
    await expect
      .poll(() => outlineResult(view))
      .toEqual({
        headings: ['Alpha launch', 'Beta section', 'Gamma detail'],
        count: '3',
        empty: false,
      });
    await replaceHeadings(FRESH_HEADINGS);

    await expect
      .poll(() => outlineResult(view))
      .toEqual({
        headings: ['Fresh destination', 'New section'],
        count: '2',
        empty: false,
      });
  });

  test('refreshes headings when the outline is reopened for the same document', async () => {
    const view = renderWithI18n(outlineTree('alpha.md'));
    await expect
      .poll(() => outlineResult(view))
      .toEqual({
        headings: ['Alpha launch', 'Beta section', 'Gamma detail'],
        count: '3',
        empty: false,
      });
    view.unmount();
    await replaceHeadings(FRESH_HEADINGS);
    const reopenedView = renderWithI18n(outlineTree('alpha.md'));

    await expect
      .poll(() => outlineResult(reopenedView))
      .toEqual({
        headings: ['Fresh destination', 'New section'],
        count: '2',
        empty: false,
      });
  });
});
