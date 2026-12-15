import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsDocName,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

vi.doMock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activeDocName: null }),
}));

const { OutlinePanel } = await import('./OutlinePanel');
const { PageListProvider } = await import('./PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');

const DOC_NAME = 'qa-journey-alpha';

const HEADINGS = [
  { level: 1, text: 'Alpha Heading', slug: 'alpha-heading' },
  { level: 2, text: 'Section One', slug: 'section-one' },
];

let headingsRequests: string[] = [];
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  headingsRequests = [];
  setBrowserBrainId('project-1');
  publishListedDocuments({ 'qa-journey-alpha': 'qa-journey-alpha.md' });
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        docName: DOC_NAME,
        docExt: '.md',
        size: 0,
        modified: '1970-01-01T00:00:00.000Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
      },
    ]),
  );
  originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    const lookedUp = documentMetadataAnswer(input);
    if (lookedUp !== null) return Promise.resolve(lookedUp);
    const docName = headingsDocName(input);
    if (docName !== null) {
      headingsRequests.push(docName);
      return Promise.resolve(documentHeadingsAnswer(docName, HEADINGS));
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
});

describe('OutlinePanel under the cloud endpoint shape', () => {
  test('an untitled registry doc still gets its headings fetched and rendered', async () => {
    render(
      <PageListProvider>
        <OutlinePanel docName={DOC_NAME} isSourceMode={false} />
      </PageListProvider>,
    );

    expect(await screen.findByRole('button', { name: 'Alpha Heading' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Section One' })).toBeTruthy();
    expect(screen.queryByText('No headings yet.')).toBeNull();

    await waitFor(() => {
      expect(headingsRequests).toContain(DOC_NAME);
    });
  });
});
