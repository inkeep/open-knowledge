import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsPath,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

import { OutlinePanel } from './OutlinePanel';
import { PageListProvider } from './PageListContext';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries,
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: null, readOnlyDocument: null }),
}));

const DOC_PATH = 'qa-journey-alpha.md';

const HEADINGS = [
  { level: 1, text: 'Alpha Heading', slug: 'alpha-heading' },
  { level: 2, text: 'Section One', slug: 'section-one' },
];

let headingsRequests: string[] = [];

beforeEach(() => {
  headingsRequests = [];
  setBrowserBrainId('project-1');
  publishListedDocuments([DOC_PATH]);
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: DOC_PATH,
        docExt: '.md',
        size: 0,
        modified: '1970-01-01T00:00:00.000Z',
        isSymlink: false,
        targetPath: null,
      },
    ]),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const lookedUp = documentMetadataAnswer(input);
    if (lookedUp !== null) return lookedUp;
    const documentPath = headingsPath(input);
    if (documentPath !== null) {
      headingsRequests.push(documentPath);
      return documentHeadingsAnswer(documentPath, HEADINGS);
    }
    throw new Error(`Unexpected fetch: ${String(input)}`);
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  vi.restoreAllMocks();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

describe('OutlinePanel under the cloud endpoint shape', () => {
  test('an untitled registry doc still gets its headings fetched and rendered', async () => {
    renderWithI18n(
      <PageListProvider>
        <OutlinePanel documentPath={DOC_PATH} isSourceMode={false} />
      </PageListProvider>,
    );

    await expect.element(page.getByRole('button', { name: 'Alpha Heading' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Section One' })).toBeTruthy();
    expect(screen.queryByText('No headings yet.')).toBeNull();

    expect(headingsRequests).toContain(DOC_PATH);
  });
});
