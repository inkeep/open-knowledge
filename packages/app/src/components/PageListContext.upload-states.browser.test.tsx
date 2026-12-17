import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { PageListProvider, usePageList } = await import('./PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');

function assetRow(path: string, extra: Record<string, unknown> = {}) {
  return {
    kind: 'asset',
    documentPath: path,
    path,
    docExt: '.png',
    assetExt: '.png',
    mediaKind: 'image',
    size: 5,
    modified: '2026-01-01T00:00:00.000Z',
    isSymlink: false,
    targetPath: null,
    ...extra,
  };
}

let listedEntries: unknown[] = [];
let latest: ReturnType<typeof usePageList> | null = null;

function Probe() {
  const value = usePageList();
  latest = value;
  return value.loading ? null : <div data-testid="settled" />;
}

beforeEach(() => {
  latest = null;
  __resetDocumentListInflightForTests();
  listBrainEntries.mockImplementation(async () => listingOf(listedEntries));
});

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
});

describe('PageListContext projects listing upload states', () => {
  test('uploading and unfinished asset rows map path to state, and stay known asset paths', async () => {
    listedEntries = [
      assetRow('assets/big.mov', { state: 'uploading', assetId: 'a1' }),
      assetRow('assets/broken.zip', { state: 'incomplete', assetId: 'a2' }),
      assetRow('assets/done.png', { assetId: 'a3', sha256: 'a'.repeat(64) }),
      assetRow('assets/odd.png', { state: 'complete' }),
      { kind: 'file', path: 'data/notes.csv', state: 'uploading' },
    ];

    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await waitFor(() => {
      expect(screen.getByTestId('settled')).not.toBeNull();
    });

    expect([...(latest?.uploadStates ?? [])]).toEqual([
      ['assets/big.mov', 'uploading'],
      ['assets/broken.zip', 'incomplete'],
      ['assets/odd.png', 'uploading'],
    ]);
    expect([...(latest?.assetPaths ?? [])].sort()).toEqual([
      'assets/big.mov',
      'assets/broken.zip',
      'assets/done.png',
      'assets/odd.png',
    ]);
  });
});
