import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'notes',
        title: 'notes',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
      { kind: 'asset', path: 'media/photo.png' },
    ]),
  );
});

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetPageListCacheForTests();
});

await loadBrainListing();
const { PageListProvider } = await import('@/components/PageListContext');
const { RenderedDiffView } = await import('./RenderedDiffView');

async function embedSrc(before: string, after: string, selector: string): Promise<string | null> {
  const diff = computeRenderedDiff(before, after);
  if (!diff.ok) throw new Error(`engine returned not-ok: ${diff.reason}`);
  const { container } = render(
    <PageListProvider>
      <RenderedDiffView diff={diff} documentPath="notes" />
    </PageListProvider>,
  );
  let src: string | null = null;
  await waitFor(() => {
    src = container.querySelector(selector)?.getAttribute('src') ?? null;
    expect(src).toBe('/media/photo.png');
  });
  return src;
}

describe('a rendered diff resolves a bare-name wiki embed the way the editor does', () => {
  test('an inserted embed loads the file it resolves to', async () => {
    expect(await embedSrc('Intro.', 'Intro.\n\n![[photo.png]]', '.ProseMirror img')).toBe(
      '/media/photo.png',
    );
  });

  test('an unchanged embed loads the file it resolves to', async () => {
    const body = 'Intro.\n\n![[photo.png]]';
    expect(await embedSrc(body, `${body}\n\nMore.`, '.ProseMirror img')).toBe('/media/photo.png');
  });

  test('a deleted embed loads the file it resolves to', async () => {
    expect(await embedSrc('Intro.\n\n![[photo.png]]', 'Intro.', '[data-diff-deleted] img')).toBe(
      '/media/photo.png',
    );
  });
});
