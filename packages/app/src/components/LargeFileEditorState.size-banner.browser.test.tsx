import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let pageList: PageList | null = null;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, useOptionalPageList: () => pageList };
});

const { ReadOnlyLargePage } = await import('./LargeFileEditorState');

const KiB = 1024;

function openPageAt600KiB(documentPath: string) {
  pageList = pageListDouble({ loading: true });
  renderWithI18n(
    <ReadOnlyLargePage
      documentPath={documentPath}
      size={600 * KiB}
      limit={DOCUMENT_OPEN_BYTE_LIMIT}
    />,
  );
}

function bannerText(): string {
  return screen.getByTestId('read-only-edit-limit-note').textContent ?? '';
}

afterEach(() => {
  cleanup();
  pageList = null;
});

describe('the read-only banner shows a size only while it describes the current file', () => {
  test.each([
    ['its content changes', () => noteServerContentChanged(['notes/big.md'])],
    ['every page may have changed', () => noteServerContentChanged(undefined)],
    [
      'the connection comes back',
      () => emitDocumentsChanged(['files', 'comments'], { reconnect: true }),
    ],
  ])('after %s, the banner names the limit without the opening size', async (_case, notify) => {
    openPageAt600KiB('notes/big.md');
    expect(bannerText()).toContain('big.md is 600 KiB, over the 512 KiB limit for editing');

    act(notify);

    await waitFor(() =>
      expect(bannerText()).toContain('big.md is over the 512 KiB limit for editing'),
    );
    expect(bannerText()).not.toContain('600 KiB');
  });

  test('a change to another page leaves the opening size in place', () => {
    openPageAt600KiB('notes/big.md');

    act(() => noteServerContentChanged(['notes/other.md']));
    expect(bannerText()).toContain('big.md is 600 KiB');

    act(() => noteServerContentChanged(['notes/big.md']));
    expect(bannerText()).toContain('big.md is over the 512 KiB limit for editing');
  });
});
