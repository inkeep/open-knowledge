import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { recordSearchOpens } from '@/lib/cloud-search-open.test-helper';
import type { DirectoryListingSource } from './file-tree-listing-source';
import { useFileTreeListing } from './use-file-tree-listing';

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const sort = { order: 'default', lexicographic: 'default', reverse: false } as const;

const source: DirectoryListingSource = {
  async listPage() {
    return { kind: 'page', page: { entries: [], nextCursor: null, revision: '1' } };
  },
  async readRevisions() {
    return { kind: 'unsupported' };
  },
};

afterEach(() => cleanup());

test('opening the file search records one files search open, and repeats or closing record none', async () => {
  const steps: string[] = [];
  recordSearchOpens(steps);
  const { result } = renderHook(() =>
    useFileTreeListing({ showHiddenFiles: false, sort, messages, source }),
  );
  await waitFor(() => expect(result.current.loading).toBe(false));

  act(() => result.current.setSearchActive(true));
  act(() => result.current.setSearchActive(true));
  expect(steps).toEqual(['search open: files']);

  act(() => result.current.setSearchActive(false));
  expect(steps).toEqual(['search open: files']);

  act(() => result.current.setSearchActive(true));
  expect(steps).toEqual(['search open: files', 'search open: files']);
});
