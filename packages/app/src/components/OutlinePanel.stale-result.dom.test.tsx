// @vitest-environment jsdom

import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { invalidateResource } from '@/lib/data/resource';
import { pageHeadings } from '@/lib/data/resources/page-headings';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsDocName,
} from '@/test-utils/document-versions-fetch.test-helper';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const DOC_NAME = 'offsite/liveblocks/liveblocks';
const HEADINGS = [
  { level: 1, text: 'Liveblocks', slug: 'liveblocks' },
  { level: 2, text: 'What is it', slug: 'what-is-it' },
  { level: 2, text: 'Comments', slug: 'comments' },
];
const REPLACEMENT_HEADINGS = [{ level: 1, text: 'Restored', slug: 'restored' }];

let pageSet = new Set<string>([DOC_NAME]);
let headingsResponse = HEADINGS;
let respondNotFound = false;
let pageListError: string | null = null;

vi.doMock('@lingui/core/macro', () => ({
  ...actualLinguiMacro,
  t: renderLinguiTemplate,
  msg: renderLinguiTemplate,
}));
vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: pageSet, error: pageListError }),
}));
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
}));
vi.doMock('@/hooks/useActiveHeading', () => ({
  useActiveHeading: () => null,
}));

const { OutlinePanel } = await import('./OutlinePanel');

function countBadge(): HTMLElement | null {
  return document.querySelector('[data-slot="panel-count"]');
}

function errorText(): string | null {
  return document.querySelector('[data-slot="panel-error"]')?.textContent ?? null;
}

describe('OutlinePanel does not present a result it can no longer refresh', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    pageSet = new Set<string>([DOC_NAME]);
    headingsResponse = HEADINGS;
    respondNotFound = false;
    pageListError = null;
    setBrowserBrainId('project-1');
    publishListedDocuments({ [DOC_NAME]: 'offsite/liveblocks/liveblocks.md' });
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const lookedUp = documentMetadataAnswer(input);
      if (lookedUp !== null) return lookedUp;
      const headingsOf = headingsDocName(input);
      if (headingsOf === null) return Response.json({}, { status: 404 });
      if (respondNotFound) {
        return publicApiError(404, 'NOT_FOUND', 'Page not found.', { resource: 'document' });
      }
      return documentHeadingsAnswer(headingsOf, headingsResponse);
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    setBrowserBrainId(null);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function renderPanel() {
    const view = render(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    await screen.findByRole('button', { name: 'Liveblocks' });
    return view;
  }

  test('a failed refetch clears the heading count instead of pairing it with the error', async () => {
    await renderPanel();
    expect(countBadge()?.textContent).toBe('3');

    respondNotFound = true;
    await act(async () => {
      await invalidateResource(pageHeadings, DOC_NAME).catch(() => {});
    });

    await screen.findByText('Failed to load headings');
    expect(errorText()).toBe('Failed to load headings');
    expect(countBadge()).toBeNull();
  });

  test('a page list that failed to load is not mistaken for a document that moved', async () => {
    await renderPanel();
    expect(countBadge()?.textContent).toBe('3');

    pageSet = new Set<string>();
    pageListError = 'Failed to load pages';
    const view = render(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    await waitFor(() => {
      expect(screen.queryByText('This page is no longer at this path.')).toBeNull();
    });
    view.unmount();
  });

  test('a document the page list has not caught up with yet is not called moved', async () => {
    pageSet = new Set<string>();
    render(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);

    await screen.findByText('No headings yet.');
    expect(screen.queryByText('This page is no longer at this path.')).toBeNull();
  });

  test('a document that leaves the page list after a successful load stops serving its headings', async () => {
    const view = await renderPanel();
    expect(countBadge()?.textContent).toBe('3');

    pageSet = new Set<string>();
    await act(async () => {
      view.rerender(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    });
    await waitFor(() => {
      expect(screen.getByRole('status')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Liveblocks' })).toBeNull();

    view.unmount();
    pageSet = new Set<string>([DOC_NAME]);
    headingsResponse = REPLACEMENT_HEADINGS;
    const reopened = render(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    await screen.findByRole('button', { name: 'Restored' });
    expect(screen.queryByRole('button', { name: 'Liveblocks' })).toBeNull();
    expect(countBadge()?.textContent).toBe('1');
    reopened.unmount();
  });

  test('a docName that leaves the page list drops both the error and the stale count without claiming the document is empty', async () => {
    const view = await renderPanel();

    respondNotFound = true;
    await act(async () => {
      await invalidateResource(pageHeadings, DOC_NAME).catch(() => {});
    });
    await screen.findByText('Failed to load headings');
    expect(errorText()).toBe('Failed to load headings');

    pageSet = new Set<string>();
    await act(async () => {
      view.rerender(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    });

    await waitFor(() => {
      expect(errorText()).toBeNull();
    });
    expect(countBadge()).toBeNull();
    expect(screen.queryByText('No headings yet.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Liveblocks' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('This page is no longer at this path.');

    view.unmount();
    pageSet = new Set<string>([DOC_NAME]);
    respondNotFound = false;
    headingsResponse = REPLACEMENT_HEADINGS;

    const reopened = render(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    await screen.findByRole('button', { name: 'Restored' });
    expect(errorText()).toBeNull();
    expect(countBadge()?.textContent).toBe('1');
    reopened.unmount();
  });
});

expectPageListDoublesToConform('usePageList');
