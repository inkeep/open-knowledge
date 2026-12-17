import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { __resetBrainListingForTests } from '@/lib/brain-listing';
import { queryClient } from '@/lib/data/query-client';
import { invalidateChannelResources } from '@/lib/data/resource';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  LINKED_TEXT_DOCUMENTS,
  RECORDED_BACKLINKS,
  RECORDED_FILE_ITEMS,
  RECORDED_FORWARD_LINKS,
} from '../../tests/meta/links-panel-local-host-fixture.test-helper';
import { LinksPanel } from './LinksPanel';
import { PageListProvider } from './PageListContext';
import { TooltipProvider } from './ui/tooltip';

const LISTING_PATH = '/v1/brains/local/files';
const BACKLINKS_PATH = '/v1/brains/local/links/backlinks';
const FORWARD_LINKS_PATH = '/v1/brains/local/links/forward';
const SETTLED_PANEL_MS = 5_000;
const MOVED_NOTICE = 'This page is no longer at this path.';

let servedItems = RECORDED_FILE_ITEMS;

function answerAsTheLocalHost(input: RequestInfo | URL): Response {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = url.searchParams.get('path') ?? '';
  if (url.pathname === LISTING_PATH && url.searchParams.get('recursive') === 'true')
    return Response.json({ items: servedItems, nextCursor: null, folderRevision: null });
  const recorded =
    url.pathname === BACKLINKS_PATH
      ? RECORDED_BACKLINKS.get(path)
      : url.pathname === FORWARD_LINKS_PATH
        ? RECORDED_FORWARD_LINKS.get(path)
        : undefined;
  if (recorded !== undefined) return Response.json(recorded);
  return Response.json(
    { type: 'urn:openknowledge:error:not-found', title: 'Not found.', status: 404 },
    { status: 404 },
  );
}

function sectionState(title: string) {
  const section = screen.getByText(title).closest('[data-slot="collapsible"]');
  if (!(section instanceof HTMLElement)) throw new Error(`the ${title} section is not rendered`);
  return {
    count: section.querySelector('[data-slot="panel-count"]')?.textContent ?? null,
    notice: section.querySelector('[data-slot="panel-empty"]')?.textContent ?? null,
    rows: within(section)
      .queryAllByRole('link')
      .map((row) => row.textContent)
      .sort(),
  };
}

function renderLinksTab(documentPath: string) {
  renderWithI18n(
    <TooltipProvider>
      <PageListProvider>
        <LinksPanel documentPath={documentPath} />
      </PageListProvider>
    </TooltipProvider>,
  );
}

function linksTabState() {
  return {
    backlinks: sectionState('Backlinks'),
    outgoing: sectionState('Outgoing'),
    localFiles: sectionState('Assets'),
  };
}

function settledLinksTab(linkedFrom: readonly string[]) {
  return {
    backlinks: { count: String(linkedFrom.length), notice: null, rows: [...linkedFrom].sort() },
    outgoing: { count: '0', notice: "This page doesn't link to anything yet.", rows: [] },
    localFiles: { count: '0', notice: 'This page references no assets.', rows: [] },
  };
}

function movedLinksTab() {
  const moved = { count: null, notice: MOVED_NOTICE, rows: [] };
  return { backlinks: moved, outgoing: moved, localFiles: moved };
}

function stopListingAndPush(path: string) {
  const unsubscribe = subscribeToDocumentsChanged(invalidateChannelResources);
  onTestFinished(unsubscribe);
  servedItems = RECORDED_FILE_ITEMS.filter((item) => item.path !== path);
  expect(servedItems).toHaveLength(RECORDED_FILE_ITEMS.length - 1);
  act(() => {
    emitDocumentsChanged(['files']);
  });
}

function linkedTextDocument(documentPath: string) {
  const linked = LINKED_TEXT_DOCUMENTS.find((candidate) => candidate.documentPath === documentPath);
  if (linked === undefined) throw new Error(`${documentPath} is not a linked text document`);
  return linked;
}

const MOVED_TEXT_DOCUMENTS = [linkedTextDocument('src/app.ts'), linkedTextDocument('config.yaml')];

beforeEach(() => {
  servedItems = RECORDED_FILE_ITEMS;
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => answerAsTheLocalHost(input)),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
});

describe('the Links tab of a local text document that pages link to', () => {
  test.each(LINKED_TEXT_DOCUMENTS)(
    'Backlinks lists the pages that link to $documentPath',
    async ({ documentPath, linkedFrom }) => {
      renderLinksTab(documentPath);

      await waitFor(
        () =>
          expect(sectionState('Backlinks')).toEqual({
            count: String(linkedFrom.length),
            notice: null,
            rows: [...linkedFrom].sort(),
          }),
        { timeout: SETTLED_PANEL_MS },
      );
    },
  );

  test.each(LINKED_TEXT_DOCUMENTS)(
    'Outgoing and Local files show that $documentPath links to nothing',
    async ({ documentPath }) => {
      renderLinksTab(documentPath);

      await waitFor(
        () =>
          expect({
            outgoing: sectionState('Outgoing'),
            localFiles: sectionState('Assets'),
          }).toEqual({
            outgoing: { count: '0', notice: "This page doesn't link to anything yet.", rows: [] },
            localFiles: {
              count: '0',
              notice: 'This page references no assets.',
              rows: [],
            },
          }),
        { timeout: SETTLED_PANEL_MS },
      );
      expect(screen.queryByText('This page is no longer at this path.')).toBeNull();
    },
  );

  test('the same Links tab on a Markdown page lists its backlink', async () => {
    renderLinksTab('target.md');

    await waitFor(
      () =>
        expect(sectionState('Backlinks')).toEqual({ count: '1', notice: null, rows: ['Page B'] }),
      { timeout: SETTLED_PANEL_MS },
    );
  });

  test.each(MOVED_TEXT_DOCUMENTS)(
    'every section says $documentPath is no longer at this path once a listing refresh drops it',
    async ({ documentPath, linkedFrom }) => {
      renderLinksTab(documentPath);
      await waitFor(() => expect(linksTabState()).toEqual(settledLinksTab(linkedFrom)), {
        timeout: SETTLED_PANEL_MS,
      });

      stopListingAndPush(documentPath);

      await waitFor(() => expect(linksTabState()).toEqual(movedLinksTab()), {
        timeout: SETTLED_PANEL_MS,
      });
    },
  );

  test('the same sections say a Markdown page is no longer at this path once a listing refresh drops it', async () => {
    renderLinksTab('target.md');
    await waitFor(() => expect(linksTabState()).toEqual(settledLinksTab(['Page B'])), {
      timeout: SETTLED_PANEL_MS,
    });

    stopListingAndPush('target.md');

    await waitFor(() => expect(linksTabState()).toEqual(movedLinksTab()), {
      timeout: SETTLED_PANEL_MS,
    });
  });
});
