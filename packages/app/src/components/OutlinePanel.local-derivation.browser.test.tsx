import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { setCommentsAvailable } from '@/comments/provider';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import {
  __resetPageListCacheForTests,
  invalidatePageListCache,
  setPageListCache,
} from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { queryClient } from '@/lib/data/query-client';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsPath,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DOC_PATH = 'notes/standup.md';
const SCRIPT_DOC_NAME = 'scripts/build.py';
const BARE_DOC_NAME = 'Makefile';
const DIAGRAM_DOC_NAME = 'diagrams/flow.mmd';
const COMMENTED_SOURCE = '# Build helper\n\n## not a heading either\nimport os\n';
const SERVER_HEADINGS: HeadingEntry[] = [
  { level: 1, text: 'From Server', slug: 'from-server' },
  { level: 2, text: 'Server Section', slug: 'server-section' },
];

function createProvider() {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: documentContext.activePath,
  });
  onTestFinished(() => {
    provider.destroy();
    provider.document.destroy();
    websocketProvider.destroy();
  });
  return provider;
}

let listedPages = new Set([DOC_PATH, SCRIPT_DOC_NAME, BARE_DOC_NAME, DIAGRAM_DOC_NAME]);
const documentContext: {
  activeProvider: HocuspocusProvider | null;
  activePath: string;
  readOnlyDocument?: { documentPath: string; docExt: '.md'; content: string };
} = {
  activeProvider: null,
  activePath: DOC_PATH,
};
const originalLocation = location.href;

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: listedPages,
    }),
}));
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => documentContext,
  useOptionalDocumentContext: () => documentContext,
}));
const { OutlinePanel } = await import('./OutlinePanel');

function outlineLabels(): string[] {
  const nav = document.querySelector<HTMLElement>('nav[aria-label="Document outline"]');
  if (!nav) return [];
  return within(nav)
    .queryAllByRole('button', { name: /^(?!Copy link to )/ })
    .map((button) => button.textContent ?? '');
}

function appendRemote(provider: HocuspocusProvider, peer: Y.Doc, text: string): void {
  const before = Y.encodeStateVector(provider.document);
  const peerText = peer.getText('source');
  peerText.insert(peerText.length, text);
  Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer, before), 'remote-peer');
}

function seedPeer(content: string): Y.Doc {
  const peer = new Y.Doc();
  onTestFinished(() => peer.destroy());
  peer.getText('source').insert(0, content);
  return peer;
}

describe('OutlinePanel derives the active document outline from the local Y.Text', () => {
  let headingRequests: number;
  let releaseFetch: (() => void) | null;
  let holdFetch: boolean;
  let failHeadings: boolean;
  let serverHeadings: () => HeadingEntry[];
  let personName: string;

  beforeEach(() => {
    listedPages = new Set([DOC_PATH, SCRIPT_DOC_NAME, BARE_DOC_NAME, DIAGRAM_DOC_NAME]);
    documentContext.readOnlyDocument = undefined;
    headingRequests = 0;
    releaseFetch = null;
    holdFetch = false;
    failHeadings = false;
    serverHeadings = () => SERVER_HEADINGS;
    personName = 'Alex';
    setBrowserBrainId('outline-mentions-project');
    publishListedDocuments([DOC_PATH, 'scripts/build.py', 'Makefile', 'diagrams/flow.mmd']);
    setCommentsAvailable(true);

    const beneath = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (
        (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() !== 'GET'
      )
        return beneath(input, init);
      const lookedUp = documentMetadataAnswer(input);
      if (lookedUp !== null) return lookedUp;
      if (localApiRoute(input) === 'comments/mention-candidates') {
        return Response.json({
          candidates: [
            {
              userId: 'usr_7km2xp9qa4ls',
              displayName: personName,
              email: null,
              mentionToken: '<@usr_7km2xp9qa4ls>',
            },
          ],
          people: [{ userId: 'usr_7km2xp9qa4ls', displayName: personName, removed: false }],
        });
      }
      const headingsOf = headingsPath(input);
      if (headingsOf === null) return beneath(input, init);
      headingRequests += 1;
      if (failHeadings) return new Response('unavailable', { status: 500 });
      if (holdFetch) {
        const { promise, resolve } = Promise.withResolvers<void>();
        releaseFetch = resolve;
        await promise;
      }
      return documentHeadingsAnswer(headingsOf, serverHeadings());
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    documentContext.activeProvider = null;
    documentContext.activePath = DOC_PATH;
    history.replaceState(null, '', originalLocation);
    __resetPageListCacheForTests();
    __resetMentionDirectoryForTests();
    setCommentsAvailable(false);

    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderPanel() {
    return renderWithI18n(<OutlinePanel documentPath={DOC_PATH} isSourceMode={false} />);
  }

  test('an admitted read-only file shows its local headings without a project listing', async () => {
    listedPages = new Set();
    const content = '# Shared heading\n\n## Details\n';
    documentContext.readOnlyDocument = { documentPath: DOC_PATH, docExt: '.md', content };
    const provider = createProvider();
    provider.document.getText('source').insert(0, content);
    provider.synced = true;
    documentContext.activeProvider = provider;
    renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['Shared heading', 'Details']));
    expect(headingRequests).toBe(0);
  });

  test('a managed skill document builds its outline locally without asking the server', async () => {
    const managed = '__skill__/global/daily-standup';
    documentContext.activePath = managed;
    const provider = createProvider();
    documentContext.activeProvider = provider;

    renderWithI18n(<OutlinePanel documentPath={managed} isSourceMode={false} />);
    const peer = seedPeer('# Daily Standup\n\n## Agenda\n');
    await act(async () => {
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
      provider.synced = true;
    });

    await waitFor(() => expect(outlineLabels()).toEqual(['Daily Standup', 'Agenda']));
    expect(headingRequests).toBe(0);
  });

  test.each(['local', 'server'] as const)(
    '%s headings resolve person names in labels and tooltips without changing navigation or source',
    async (source) => {
      const markdown = '# Review <@usr_7km2xp9qa4ls> and <@usr_unknown12345>\n';
      const heading = extractHeadings(markdown)[0];
      serverHeadings = () => [heading];
      const provider = createProvider();
      provider.document.getText('source').insert(0, markdown);
      provider.synced = source === 'local';
      documentContext.activeProvider = provider;
      const listener = vi.fn();
      window.addEventListener('openknowledge:outline-nav', listener);
      try {
        renderPanel();
        const button = await screen.findByRole('button', { name: 'Review Alex and Unknown user' });
        expect(button.title).toBe('Review Alex and Unknown user');
        fireEvent.click(button);
        expect(listener.mock.calls[0][0].detail).toEqual({
          documentPath: DOC_PATH,
          index: 0,
          slug: heading.slug,
          occurrence: 0,
          mode: 'wysiwyg',
        });
        expect(provider.document.getText('source').toString()).toBe(markdown);
      } finally {
        window.removeEventListener('openknowledge:outline-nav', listener);
      }
    },
  );

  test('refreshes a renamed person when returning to the window', async () => {
    onTestFinished(() => focusManager.setEventListener(() => () => {}));
    routeQueryFocusToReturns(focusManager);
    serverHeadings = () => extractHeadings('# <@usr_7km2xp9qa4ls>\n');
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Alex' })).toBeTruthy();
    personName = 'Alexandra';
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(await screen.findByRole('button', { name: 'Alexandra' })).toBeTruthy();
  });

  test('remote collaborator edits update the outline without any server headings request', async () => {
    const provider = createProvider();
    const peer = seedPeer('---\ntitle: Standup\n---\n\n# Standup\n\n## Notes\n');
    Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
    provider.synced = true;
    documentContext.activeProvider = provider;

    renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['Standup', 'Notes']));

    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        appendRemote(provider, peer, `\n## Item ${i}\n`);
      });
    }
    await waitFor(() =>
      expect(outlineLabels()).toEqual([
        'Standup',
        'Notes',
        'Item 0',
        'Item 1',
        'Item 2',
        'Item 3',
        'Item 4',
      ]),
    );

    await act(async () => {
      appendRemote(provider, peer, '\n```md\n# fenced, not a heading\n```\n\n## Notes\n');
    });
    await waitFor(() => expect(outlineLabels()).toHaveLength(8));
    expect(outlineLabels().at(-1)).toBe('Notes');

    expect(headingRequests).toBe(0);
  });

  test('a cloud viewer following a steady stream of remote edits never asks the server for headings', async () => {
    history.replaceState(null, '', '/projects/outline-mentions-project/');
    const provider = createProvider();
    const peer = seedPeer('# Meeting\n');
    Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
    provider.synced = true;
    documentContext.activeProvider = provider;
    serverHeadings = () => extractHeadings(peer.getText('source').toString());

    renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['Meeting']));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const speakers = ['Ana', 'Ben', 'Cho', 'Dev', 'Eli', 'Fay'];
    for (const speaker of speakers) {
      await act(async () => {
        appendRemote(provider, peer, `\n## ${speaker}\n\n- update\n`);
        await vi.advanceTimersByTimeAsync(350);
      });
    }

    expect(outlineLabels()).toEqual(['Meeting', ...speakers]);
    expect(headingRequests).toBe(0);
  });

  test('before the provider syncs, the server answers and the empty local text does not blank the outline', async () => {
    const provider = createProvider();
    documentContext.activeProvider = provider;

    renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['From Server', 'Server Section']));
    expect(headingRequests).toBe(1);
    expect(screen.queryByText('No headings yet.')).toBeNull();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      provider.document.getText('source').insert(0, 'typed before the first sync');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    vi.useRealTimers();
    expect(outlineLabels()).toEqual(['From Server', 'Server Section']);
    expect(screen.queryByText('No headings yet.')).toBeNull();
    provider.document.getText('source').delete(0, provider.document.getText('source').length);

    const peer = seedPeer('# Synced Title\n\n## Synced Section\n');
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.document));
    await act(async () => {
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
      provider.synced = true;
    });
    await waitFor(() => expect(outlineLabels()).toEqual(['Synced Title', 'Synced Section']));

    await act(async () => {
      appendRemote(provider, peer, '\n## After Sync\n');
    });
    await waitFor(() =>
      expect(outlineLabels()).toEqual(['Synced Title', 'Synced Section', 'After Sync']),
    );
    expect(headingRequests).toBe(1);
  });

  test('a sync that lands while the fallback request is in flight keeps the local outline', async () => {
    holdFetch = true;
    const provider = createProvider();
    documentContext.activeProvider = provider;

    renderPanel();
    await waitFor(() => expect(releaseFetch).not.toBeNull());

    const peer = seedPeer('# Live Title\n');
    await act(async () => {
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
      provider.synced = true;
    });
    await waitFor(() => expect(outlineLabels()).toEqual(['Live Title']));

    await act(async () => {
      releaseFetch?.();
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(outlineLabels()).toEqual(['Live Title']);
  });

  test('returning to a document before it syncs asks the server again instead of showing its first answer', async () => {
    const first = createProvider();
    documentContext.activeProvider = first;
    const view = renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['From Server', 'Server Section']));

    await act(async () => {
      Y.applyUpdate(first.document, Y.encodeStateAsUpdate(seedPeer('# Edited Here\n')));
      first.synced = true;
    });
    await waitFor(() => expect(outlineLabels()).toEqual(['Edited Here']));
    view.unmount();

    serverHeadings = () => [{ level: 1, text: 'Edited Here', slug: 'edited-here' }];
    documentContext.activeProvider = createProvider();
    renderPanel();

    expect(outlineLabels()).not.toContain('From Server');
    await waitFor(() => expect(outlineLabels()).toEqual(['Edited Here']));
    expect(headingRequests).toBe(2);
  });

  test('after a disconnect the outline keeps following local edits without fetching', async () => {
    const provider = createProvider();
    const peer = seedPeer('# Offline\n');
    Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'remote-peer');
    provider.synced = true;
    documentContext.activeProvider = provider;

    renderPanel();
    await waitFor(() => expect(outlineLabels()).toEqual(['Offline']));

    await act(async () => {
      provider.onClose();
      provider.forwardClose({ event: new CloseEvent('close') });
    });
    await act(async () => {
      const text = provider.document.getText('source');
      text.insert(text.length, '\n## Typed While Offline\n');
    });
    await waitFor(() => expect(outlineLabels()).toEqual(['Offline', 'Typed While Offline']));
    expect(headingRequests).toBe(0);
  });

  function listDocument(documentPath: string, docExt: string, path: string): void {
    setPageListCache({
      pages: new Set([documentPath]),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      pageExtensions: new Map([[documentPath, docExt]]),
      documentIndex: documentIndexOf(new Set([storedDocumentPath(path)]), true),
      scope: brainDirectoryScope(),
    });
  }

  function openActive(documentPath: string, source: string): HocuspocusProvider {
    const provider = createProvider();
    provider.document.getText('source').insert(0, source);
    provider.synced = true;
    documentContext.activeProvider = provider;
    documentContext.activePath = documentPath;
    return provider;
  }

  test.each([
    { documentPath: SCRIPT_DOC_NAME, docExt: '', path: 'scripts/build.py' },
    { documentPath: BARE_DOC_NAME, docExt: '', path: 'Makefile' },
    { documentPath: DIAGRAM_DOC_NAME, docExt: '', path: 'diagrams/flow.mmd' },
  ])(
    'a text document whose source has a # comment line shows no headings ($documentPath)',
    async ({ documentPath, docExt, path }) => {
      listDocument(documentPath, docExt, path);
      const provider = openActive(documentPath, COMMENTED_SOURCE);

      renderWithI18n(<OutlinePanel documentPath={documentPath} isSourceMode={false} />);

      expect(await screen.findByText('No headings yet.')).toBeTruthy();
      expect(outlineLabels()).toEqual([]);
      expect(headingRequests).toBe(0);
      expect(provider.document.getText('source').toString()).toBe(COMMENTED_SOURCE);
    },
  );

  test('a page whose name is also a text name keeps its outline from its own headings', async () => {
    listDocument(BARE_DOC_NAME, '.md', 'Makefile.md');
    openActive(BARE_DOC_NAME, COMMENTED_SOURCE);

    renderWithI18n(<OutlinePanel documentPath={BARE_DOC_NAME} isSourceMode={false} />);

    await waitFor(() => expect(outlineLabels()).toEqual(['Build helper', 'not a heading either']));
    expect(headingRequests).toBe(0);
  });

  test('a page named like a text file waits for the listing instead of showing an empty outline', async () => {
    invalidatePageListCache();
    openActive(BARE_DOC_NAME, COMMENTED_SOURCE);

    renderWithI18n(<OutlinePanel documentPath={BARE_DOC_NAME} isSourceMode={false} />);

    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText('No headings yet.')).toBeNull();
    act(() => listDocument(BARE_DOC_NAME, '.md', 'Makefile.md'));
    await waitFor(() => expect(outlineLabels()).toEqual(['Build helper', 'not a heading either']));
  });

  test.each([
    {
      answer: 'headings',
      shown: () => expect(outlineLabels()).toEqual(['From Server', 'Server Section']),
    },
    {
      answer: 'a failure',
      shown: () => expect(screen.getByText('Failed to load headings')).toBeTruthy(),
    },
  ])(
    'a page answer with $answer left from before the name became a text document is not shown for it',
    async ({ answer, shown }) => {
      failHeadings = answer === 'a failure';
      listDocument(BARE_DOC_NAME, '.md', 'Makefile.md');

      renderWithI18n(<OutlinePanel documentPath={BARE_DOC_NAME} isSourceMode={false} />);
      await waitFor(shown);

      act(() => listDocument(BARE_DOC_NAME, '', 'Makefile'));
      expect(await screen.findByText('No headings yet.')).toBeTruthy();
      expect(outlineLabels()).toEqual([]);
      expect(screen.queryByText('Failed to load headings')).toBeNull();
    },
  );

  test('a panel for a document that is not the active one still asks the server', async () => {
    const provider = createProvider();
    provider.synced = true;
    provider.document.getText('source').insert(0, '# Other Doc\n');
    documentContext.activeProvider = provider;
    documentContext.activePath = 'some/other-doc';

    try {
      renderPanel();
      await waitFor(() => expect(outlineLabels()).toEqual(['From Server', 'Server Section']));
      expect(headingRequests).toBe(1);
    } finally {
      documentContext.activePath = DOC_PATH;
    }
  });
});

expectPageListDoublesToConform('usePageList');
