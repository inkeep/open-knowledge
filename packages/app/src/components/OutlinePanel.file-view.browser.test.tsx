import type { HocuspocusProvider } from '@hocuspocus/provider';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { OutlinePanel } from '@/components/OutlinePanel';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import {
  brainApiQuery,
  brainApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DOC_NAME = 'guides/onboarding';

type Listener = (payload?: unknown) => void;

class FakeProvider {
  readonly document = new Y.Doc();
  isSynced = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, fn: Listener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  off(event: string, fn: Listener): this {
    this.listeners.get(event)?.delete(fn);
    return this;
  }

  markSynced(): void {
    this.isSynced = true;
    for (const fn of Array.from(this.listeners.get('synced') ?? [])) fn({ state: true });
  }
}

const state = vi.hoisted(() => ({
  documentContext: {
    activeProvider: null as unknown,
    activeDocName: 'guides/onboarding',
    readOnlyDocument: undefined as { docName: string; docExt: '.md'; content: string } | undefined,
  },
  listedPages: new Set<string>(),
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => state.documentContext,
  useOptionalDocumentContext: () => state.documentContext,
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ pages: state.listedPages }),
}));
vi.mock('@/hooks/useActiveHeading', () => ({ useActiveHeading: () => null }));

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  docName: DOC_NAME,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

let outlineRequests: string[];

function isOutlineRead(input: RequestInfo | URL): boolean {
  const route = brainApiRoute(input) ?? '';
  return route === 'documents/lookup' || /^documents\/[^/]+\/headings$/.test(route);
}

function recordOutlineRead(input: RequestInfo | URL): boolean {
  if (!isOutlineRead(input)) return false;
  outlineRequests.push(brainApiQuery(input).get('path') ?? brainApiRoute(input) ?? '');
  return true;
}
let failureShown: boolean;
let observer: MutationObserver;

function outlineLabels(): string[] {
  const nav = document.querySelector('nav[aria-label="Document outline"]');
  if (!nav) return [];
  return within(nav as HTMLElement)
    .queryAllByRole('button', { name: /^(?!Copy link to )/ })
    .map((button) => button.textContent ?? '');
}

beforeEach(() => {
  window.history.replaceState(null, '', '/review-crew/handbook/');
  setBrowserBrainId(null);
  state.documentContext.activeProvider = null;
  state.documentContext.readOnlyDocument = undefined;
  state.listedPages = new Set();
  outlineRequests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      recordOutlineRead(input);
      return new Response('unavailable', { status: 500 });
    }),
  );
  failureShown = false;
  observer = new MutationObserver(() => {
    if (document.body.textContent?.includes('Failed to load headings')) failureShown = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
});

afterEach(() => {
  observer.disconnect();
  cleanup();
  queryClient.clear();
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('OutlinePanel on a shared file page in Cloud web', () => {
  test('waits for the page and never shows a heading failure while it loads', async () => {
    state.documentContext.readOnlyDocument = { docName: DOC_NAME, docExt: '.md', content: '' };
    const provider = new FakeProvider();
    state.documentContext.activeProvider = provider as unknown as HocuspocusProvider;

    renderWithI18n(
      <FileAccessContext value={SHARED_FILE}>
        <OutlinePanel docName={DOC_NAME} isSourceMode={false} />
      </FileAccessContext>,
    );
    expect(await screen.findByRole('heading', { name: 'Outline' })).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText('No headings yet.')).toBeNull();

    await act(async () => {
      const peer = new Y.Doc();
      peer.getText('source').insert(0, '# Onboarding\n');
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer));
      provider.markSynced();
    });

    await waitFor(() => expect(outlineLabels()).toEqual(['Onboarding']));
    expect(failureShown).toBe(false);
    expect(outlineRequests).toEqual([]);
  });

  test.each([
    {
      failure: 'a server error',
      answer: () => new Response('unavailable', { status: 500 }),
      asked: [`${DOC_NAME}.md`],
    },
    {
      failure: 'a brain the server does not have',
      answer: () => publicApiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' }),
      asked: [`${DOC_NAME}.md`],
    },
  ])(
    'a brain page whose headings request meets $failure still shows the failure',
    async ({ answer, asked }) => {
      setBrowserBrainId(SHARED_FILE.brainId);
      publishListedDocuments({ [DOC_NAME]: `${DOC_NAME}.md` });
      state.listedPages = new Set([DOC_NAME]);
      state.documentContext.activeProvider = new FakeProvider() as unknown as HocuspocusProvider;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          recordOutlineRead(input);
          return answer();
        }),
      );

      renderWithI18n(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);

      expect(await screen.findByText('Failed to load headings')).toBeTruthy();
      expect(failureShown).toBe(true);
      expect(outlineRequests).toEqual(asked);
    },
  );

  test('a brain page the server does not have yet waits for the open page, never a heading failure', async () => {
    setBrowserBrainId(SHARED_FILE.brainId);
    publishListedDocuments({ [DOC_NAME]: `${DOC_NAME}.md` });
    state.listedPages = new Set([DOC_NAME]);
    const provider = new FakeProvider();
    state.documentContext.activeProvider = provider as unknown as HocuspocusProvider;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (!recordOutlineRead(input)) return new Response(null, { status: 404 });
        return publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });
      }),
    );

    renderWithI18n(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
    await waitFor(() => expect(outlineRequests).toEqual([`${DOC_NAME}.md`]));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText('No headings yet.')).toBeNull();

    await act(async () => {
      const peer = new Y.Doc();
      peer.getText('source').insert(0, '# Onboarding\n');
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer));
      provider.markSynced();
    });

    await waitFor(() => expect(outlineLabels()).toEqual(['Onboarding']));
    expect(failureShown).toBe(false);
  });

  test('an open page that never syncs stops waiting after 30 seconds and shows the heading failure', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setBrowserBrainId(SHARED_FILE.brainId);
      publishListedDocuments({ [DOC_NAME]: `${DOC_NAME}.md` });
      state.listedPages = new Set([DOC_NAME]);
      state.documentContext.activeProvider = new FakeProvider() as unknown as HocuspocusProvider;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          if (!recordOutlineRead(input)) return new Response(null, { status: 404 });
          return publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' });
        }),
      );

      renderWithI18n(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
      await vi.waitFor(() => expect(outlineRequests).toEqual([`${DOC_NAME}.md`]));
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(29_000);
      });
      expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(failureShown).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await vi.waitFor(() => expect(screen.getByText('Failed to load headings')).toBeTruthy());
      expect(logged).toHaveBeenCalledWith(
        '[outline] heading request failed',
        expect.objectContaining({ docName: DOC_NAME }),
      );
    } finally {
      logged.mockRestore();
      vi.useRealTimers();
    }
  });
});
