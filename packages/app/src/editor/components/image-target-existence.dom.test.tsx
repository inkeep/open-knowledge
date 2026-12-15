import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';

const listing = pageListDouble();

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));

const { useImageTargetExistence } = await import('./image-target-existence');

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const LOCAL_PATHNAME = '/';

function existenceAt(pathname: string, src: string) {
  window.history.replaceState(null, '', pathname);
  return renderHook(() => useImageTargetExistence(src)).result.current;
}

describe('useImageTargetExistence keys "cannot tell" on whether the listing has settled, on every host', () => {
  afterEach(() => {
    window.history.replaceState(null, '', LOCAL_PATHNAME);
    listing.loading = false;
  });

  test('a cloud project host with a settled empty listing answers missing, the same as local', () => {
    expect(existenceAt(CLOUD_BRAIN_PATHNAME, '/assets/sha256-abc.png')).toBe('missing');
  });

  test('a local host with a settled empty listing answers missing for the same src', () => {
    expect(existenceAt(LOCAL_PATHNAME, '/assets/sha256-abc.png')).toBe('missing');
  });

  test('a cloud project host answers unknown only while its listing is still loading', () => {
    listing.loading = true;
    expect(existenceAt(CLOUD_BRAIN_PATHNAME, '/assets/sha256-abc.png')).toBe('unknown');
  });
});

describe('useImageTargetExistence counts a listed text document as an existing target', () => {
  afterEach(() => {
    window.history.replaceState(null, '', LOCAL_PATHNAME);
    listing.pageMeta = new Map();
  });

  test('a cloud page that points at a text document finds it, while a page that only carries the name does not', () => {
    listing.pageMeta = new Map([
      ['diagrams/board.excalidraw', { size: 1, modified: '', docExt: '' }],
      ['scripts/run.py', { size: 1, modified: '', docExt: '.md' }],
    ]);
    expect(existenceAt(CLOUD_BRAIN_PATHNAME, '/diagrams/board.excalidraw')).toBe('exists');
    expect(existenceAt(CLOUD_BRAIN_PATHNAME, '/scripts/run.py')).toBe('missing');
  });
});

expectPageListDoublesToConform('useOptionalPageList');
