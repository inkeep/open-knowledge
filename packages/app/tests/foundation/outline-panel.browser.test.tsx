import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { cleanup, type RenderResult, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { OutlinePanel } from '@/components/OutlinePanel';
import { PageListProvider } from '@/components/PageListContext';
import { Textarea } from '@/components/ui/textarea';
import { __resetPageListCacheForTests, getPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { queryClient } from '@/lib/data/query-client';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { stubApiRoutes } from './api-routes.test-helper';
import {
  advanceTime,
  clickAndFlush,
  transitionsSettled,
  useControlledTime,
} from './controlled-time.test-helper';
import { renderWithI18n } from './render-with-i18n.test-helper';

const DOC_NAME = 'offsite/liveblocks/liveblocks';
const DOC_PATH = `${DOC_NAME}.md`;
const DOC_ID = generateResourceId('document');
const BRAIN_ID = 'project-1';
const HEADINGS = [
  { level: 1, text: 'Liveblocks', slug: 'liveblocks' },
  { level: 2, text: 'What is it', slug: 'what-is-it' },
  { level: 2, text: 'Comments', slug: 'comments' },
];

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
}));

let listedPages: string[] = [];

function renderOutline(): RenderResult {
  return renderWithI18n(
    <>
      <PageListProvider>
        <OutlinePanel docName={DOC_NAME} isSourceMode={false} />
      </PageListProvider>
      <Textarea aria-label="Editor stand-in" />
      <div data-testid="elsewhere" className="fixed right-0 bottom-0 size-8" />
    </>,
  );
}

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function shown(element: Element): boolean {
  return element.checkVisibility({ opacityProperty: true });
}

function statusTexts(view: RenderResult): (string | null)[] {
  return view.getAllByRole('status').map((status) => status.textContent);
}

async function pointElsewhere(view: RenderResult): Promise<void> {
  await userEvent.hover(view.getByTestId('elsewhere'));
}

function outlineHeadings(view: RenderResult): (string | null)[] {
  const outline = view.queryByRole('navigation', { name: 'Document outline' });
  if (outline === null) return [];
  return within(outline)
    .queryAllByRole('button', { name: /^(?!Copy link to )/ })
    .map((button) => button.textContent);
}

function headingCount(view: RenderResult): string | null | undefined {
  return view.container.querySelector('[data-slot="panel-count"]')?.textContent;
}

describe('OutlinePanel under the production compiler', () => {
  beforeAll(async () => {
    await loadBrainListing();
  });
  beforeEach(() => {
    listedPages = [DOC_NAME];
    __resetPageListCacheForTests();
    __resetDocumentListInflightForTests();
    stubApiRoutes({
      [`/v1/brains/${BRAIN_ID}/files`]: () =>
        Response.json(
          filePage(
            listedPages.map((docName) =>
              documentItem(`${docName}.md`, {
                ...(docName === DOC_NAME ? { id: DOC_ID } : {}),
                title: 'Liveblocks',
                size: 1,
                updatedAt: '2026-10-05T00:00:00.000Z',
              }),
            ),
          ),
        ),
      [`/v1/brains/${BRAIN_ID}/documents/lookup`]: (url) => {
        const path = url.searchParams.get('path');
        if (path !== DOC_PATH) throw new Error(`the test stubs no document at ${path}`);
        return Response.json({
          kind: 'document',
          id: DOC_ID,
          brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
          path: DOC_PATH,
          title: 'Liveblocks',
          documentType: 'markdown',
          size: 1,
          version: 'e1.1',
          executable: false,
          createdAt: '2026-10-05T00:00:00.000Z',
          updatedAt: '2026-10-05T00:00:00.000Z',
        });
      },
      [`/v1/brains/${BRAIN_ID}/documents/${DOC_ID}/headings`]: () =>
        Response.json({
          document: { ...documentMetadata(DOC_PATH), id: DOC_ID, title: 'Liveblocks' },
          items: HEADINGS,
          nextCursor: null,
        }),
    });
    setBrowserBrainId(BRAIN_ID);
    publishListedDocuments({ [DOC_NAME]: DOC_PATH });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('after a successful load the outline lists the three returned headings and counts them', async () => {
    const view = renderOutline();
    await view.findByRole('button', { name: 'Liveblocks' });

    expect(outlineHeadings(view)).toEqual(['Liveblocks', 'What is it', 'Comments']);
    expect(headingCount(view)).toBe('3');
  });

  test('a document that leaves the page list after a successful load stops serving its headings and says it moved', async () => {
    const view = renderOutline();
    await view.findByRole('button', { name: 'Liveblocks' });

    listedPages = [];
    emitDocumentsChanged(['files']);
    await vi.waitFor(
      () => {
        expect(getPageListCache()?.pages.has(DOC_NAME)).toBe(false);
      },
      { timeout: 5_000 },
    );

    expect
      .soft(view.queryByRole('status')?.textContent)
      .toBe('This page is no longer at this path.');
    expect.soft(outlineHeadings(view)).toEqual([]);
  });

  test('a section link copies the address of its heading and says "Copied" at the icon', async () => {
    const write = clipboardAccepts();
    const view = renderOutline();
    const copy = await view.findByRole('button', { name: 'Copy link to What is it' });

    await userEvent.click(copy);

    await vi.waitFor(() => expect(statusTexts(view)).toContain('Copied'));
    expect(write).toHaveBeenCalledWith(
      `${window.location.origin}${window.location.pathname}#/${DOC_PATH}#what-is-it`,
    );
  });

  test('a refused section link copy says "Couldn\'t copy" at the icon', async () => {
    clipboardRefuses();
    const view = renderOutline();
    const copy = await view.findByRole('button', { name: 'Copy link to What is it' });

    await userEvent.click(copy);

    await vi.waitFor(() => expect(statusTexts(view)).toContain("Couldn't copy"));
  });

  test('pressing a section link leaves keyboard focus where it was', async () => {
    clipboardAccepts();
    const view = renderOutline();
    const copy = await view.findByRole('button', { name: 'Copy link to What is it' });
    const editor = view.getByRole('textbox', { name: 'Editor stand-in' });
    editor.focus();

    await userEvent.click(copy);

    await vi.waitFor(() => expect(statusTexts(view)).toContain('Copied'));
    expect(document.activeElement).toBe(editor);
  });

  test('a section link is hidden at rest and shows when its row is pointed at or the link is tabbed to', async () => {
    const view = renderOutline();
    const heading = await view.findByRole('button', { name: 'What is it' });
    const copy = view.getByRole('button', { name: 'Copy link to What is it' });
    await pointElsewhere(view);
    await vi.waitFor(() => expect(shown(copy)).toBe(false));

    await userEvent.hover(heading);
    await vi.waitFor(() => expect(shown(copy)).toBe(true));
    await pointElsewhere(view);
    await vi.waitFor(() => expect(shown(copy)).toBe(false));

    heading.focus();
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(copy);
    await vi.waitFor(() => expect(shown(copy)).toBe(true));
  });

  test('a section link stays shown while "Copied" lasts after the pointer leaves, then hides again', async () => {
    clipboardAccepts();
    const view = renderOutline();
    const heading = await view.findByRole('button', { name: 'What is it' });
    const copy = view.getByRole('button', { name: 'Copy link to What is it' });
    await userEvent.hover(heading);
    await vi.waitFor(() => expect(shown(copy)).toBe(true));

    useControlledTime();
    await clickAndFlush(copy);
    expect(statusTexts(view)).toContain('Copied');
    await pointElsewhere(view);
    await transitionsSettled();

    expect(statusTexts(view)).toContain('Copied');
    expect(shown(copy)).toBe(true);
    await advanceTime(1500);
    expect(statusTexts(view)).not.toContain('Copied');
    await transitionsSettled();
    expect(shown(copy)).toBe(false);
  });
});
