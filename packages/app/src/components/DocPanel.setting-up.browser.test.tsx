import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { brainCapabilities, type CloudBrain } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { loadResource } from '@/lib/data/resource';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { shareBrain } from '@/lib/share/share-reads';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentIdOf,
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

type Listener = (payload?: unknown) => void;

class OpenPage {
  readonly document = new Y.Doc();
  readonly configuration = { name: 'notes.md' };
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

  type(text: string): void {
    const source = this.document.getText('source');
    source.insert(source.length, text);
  }

  syncWithServer(documentId: string): void {
    this.document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
    this.isSynced = true;
    for (const fn of Array.from(this.listeners.get('synced') ?? [])) fn({ state: true });
  }
}

const rig = vi.hoisted(() => ({
  documentContext: {
    activeProvider: null as unknown,
    activePath: 'notes.md',
    principal: { id: 'creator' },
    principalState: { kind: 'known', principal: { id: 'creator' } },
    retryPrincipal: () => {},
    recycleDocument: () => {},
  },
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => rig.documentContext,
  useOptionalDocumentContext: () => rig.documentContext,
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
  useOptionalPageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));
vi.mock('@/hooks/useActiveHeading', () => ({ useActiveHeading: () => null }));
vi.mock('@/editor/active-editor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/active-editor')>()),
  useVisibleEditorForDoc: () => null,
}));
vi.mock('@/comments/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/provider')>()),
  useCommentsAvailable: () => true,
  useCommentsServed: () => 'served',
}));
vi.mock('@/comments/use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));
vi.mock('@/comments/v1-store', async (importOriginal) => {
  const ready = { status: 'ready', threads: [], refreshing: false, failure: null } as const;
  return {
    ...(await importOriginal<typeof import('@/comments/v1-store')>()),
    refreshCommentThreads: async () => ready,
    useCommentThreads: () => ready,
    useCommentsListLiveness: () => 'live',
    useDeletedCommentThreadIds: () => [],
  };
});

const { DocPanel } = await import('@/components/DocPanel');

const BRAIN_ID = '0195ca00-0000-7000-8000-0000000000aa';
const BRAIN_PATH = `/projects/${BRAIN_ID}`;
const WAITING = 'Starts once setup finishes.';
const OLD_NOTICE = 'Available when setup finishes.';
const COMMENT_INVITATION = 'No comments yet. Select text in the document to add one.';
const NO_ACCESS = 'Comments aren’t available with your current access.';

let page: OpenPage;
let brainReady: boolean;
let brainRoutes: string[];
let permissionReads: number;

function brainRead(): CloudBrain {
  return {
    id: BRAIN_ID,
    kind: 'cloud',
    workspaceId: 'workspace',
    name: 'Roadmap',
    alias: 'roadmap',
    description: '',
    status: brainReady ? 'ready' : 'pending',
    origin: null,
    url: null,
    collabUrl: null,
    audience: 'restricted',
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...(brainReady
      ? brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false })
      : brainCapabilities({ kind: 'setting_up' })),
    lastOpenedAt: null,
    owners: [],
  };
}

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
  if (url.pathname === `/v1/brains/${BRAIN_ID}`) {
    permissionReads += 1;
    return Promise.resolve(Response.json(brainRead()));
  }
  const route = brainApiRoute(input);
  if (route !== null) brainRoutes.push(route);
  const metadata = documentMetadataAnswer(input);
  if (metadata !== null) return Promise.resolve(metadata);
  if (listsDocumentVersions(input))
    return Promise.resolve(Response.json({ items: [], nextCursor: null }));
  return heldUntilAborted(input, init);
}

function renderPanel(activeTab: 'outline' | 'links' | 'graph' | 'timeline' | 'comments') {
  return renderWithI18n(
    <TooltipProvider>
      <div className="h-[32rem]">
        <DocPanel
          documentPath="notes.md"
          isSourceMode={false}
          activeTab={activeTab}
          onActiveTabChange={() => {}}
        />
      </div>
    </TooltipProvider>,
  );
}

function outlineLabels(): string[] {
  const nav = document.querySelector<HTMLElement>('nav[aria-label="Document outline"]');
  if (nav === null) return [];
  return within(nav)
    .queryAllByRole('button', { name: /^(?!Copy link to )/ })
    .map((button) => button.textContent ?? '');
}

function finishSetup(): void {
  brainReady = true;
  act(() => presentPendingBrain(null));
  act(() => page.syncWithServer('doc-1'));
}

function failureShown(panel: HTMLElement): boolean {
  return (
    within(panel).queryByRole('alert') !== null ||
    panel.querySelector('[data-slot="panel-error"], .text-destructive') !== null
  );
}

beforeEach(() => {
  queryClient.clear();
  initializeBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
  bindPendingBrainPrincipal({
    id: 'creator',
    display_name: 'Creator',
    display_email: '',
    displayName: 'Creator',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-11-17T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  window.history.pushState(null, '', `${BRAIN_PATH}/notes.md`);
  page = new OpenPage();
  page.type('# Launch plan\n\nDrafted before setup finished.\n\n## Goals\n');
  rig.documentContext.activeProvider = page as unknown as HocuspocusProvider;
  brainReady = false;
  brainRoutes = [];
  permissionReads = 0;
  vi.stubGlobal('fetch', vi.fn(answer));
  setAdvertisedServerCapabilities({ linkGraph: true });
  presentPendingBrain(BRAIN_ID);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  act(() => presentPendingBrain(null));
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetServerCapabilitiesStoreForTests();
  switchBrainScope({ brainPath: null });
  initializeBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  window.history.pushState(null, '', '/');
  page.document.destroy();
});

describe('the right pane while a new Brain is being set up', () => {
  test('Outline lists the open page’s headings and follows what is typed, asking the server for none', async () => {
    renderPanel('outline');

    await waitFor(() => expect(outlineLabels()).toEqual(['Launch plan', 'Goals']));
    act(() => page.type('\n## Open questions\n'));
    await waitFor(() =>
      expect(outlineLabels()).toEqual(['Launch plan', 'Goals', 'Open questions']),
    );

    const panel = screen.getByRole('tabpanel', { name: 'Outline' });
    expect(panel.textContent).not.toContain(OLD_NOTICE);
    expect(failureShown(panel)).toBe(false);
    expect(brainRoutes).toEqual([]);
  });

  test.each([
    ['timeline', 'Timeline'],
    ['links', 'Links'],
    ['graph', 'Graph'],
  ] as const)(
    '%s says, in neutral words, that it starts once setup finishes, asking the server for nothing',
    async (tab, name) => {
      renderPanel(tab);

      const panel = await screen.findByRole('tabpanel', { name });
      expect(await within(panel).findByText(WAITING)).toBeVisible();
      expect(panel.textContent).not.toContain(OLD_NOTICE);
      expect(failureShown(panel)).toBe(false);
      expect(brainRoutes).toEqual([]);
    },
  );

  test('Comments shows its own panel waiting for the Brain, never the setup notice or a refusal', async () => {
    renderPanel('comments');
    await screen.findByRole('region', { name: 'Comments' });
    await act(async () => {
      await queryClient.refetchQueries();
    });

    const panel = screen.getByRole('region', { name: 'Comments' });
    expect(within(panel).getByText(WAITING)).toBeVisible();
    expect(panel.getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('tabpanel', { name: 'Comments' }).textContent).not.toContain(
      OLD_NOTICE,
    );
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
    expect(failureShown(panel)).toBe(false);
    expect(permissionReads).toBe(0);
  });
  test('Comments still waits for setup when the Brain’s setting-up permissions were already read', async () => {
    await loadResource(shareBrain, {});
    expect(permissionReads).toBe(1);

    renderPanel('comments');

    const panel = await screen.findByRole('region', { name: 'Comments' });
    expect(within(panel).getByText(WAITING)).toBeVisible();
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
    expect(failureShown(panel)).toBe(false);
  });
});

describe('the right pane once setup finishes', () => {
  test('Outline keeps the page’s headings without a server read', async () => {
    renderPanel('outline');
    await waitFor(() => expect(outlineLabels()).toEqual(['Launch plan', 'Goals']));

    finishSetup();

    await waitFor(() => expect(outlineLabels()).toEqual(['Launch plan', 'Goals']));
    expect(brainRoutes).toEqual([]);
  });

  test('Outline keeps following what is typed before the page first syncs with the server', async () => {
    renderPanel('outline');
    await waitFor(() => expect(outlineLabels()).toEqual(['Launch plan', 'Goals']));

    brainReady = true;
    act(() => presentPendingBrain(null));
    act(() => page.type('\n## Next steps\n'));

    await waitFor(() => expect(outlineLabels()).toEqual(['Launch plan', 'Goals', 'Next steps']));
    expect(brainRoutes).toEqual([]);
  });

  test('Timeline loads the page history', async () => {
    renderPanel('timeline');
    const panel = await screen.findByRole('tabpanel', { name: 'Timeline' });
    await within(panel).findByText(WAITING);

    finishSetup();

    await within(panel).findByText('No history yet');
    expect(within(panel).queryByText(WAITING)).toBeNull();
    expect(brainRoutes).toContain(`documents/${documentIdOf('notes.md')}/versions`);
  });

  test.each([
    ['links', 'Links'],
    ['graph', 'Graph'],
  ] as const)('%s starts reading the Brain', async (tab, name) => {
    renderPanel(tab);
    const panel = await screen.findByRole('tabpanel', { name });
    await within(panel).findByText(WAITING);

    finishSetup();

    await waitFor(() => expect(brainRoutes).not.toEqual([]));
    expect(within(panel).queryByText(WAITING)).toBeNull();
  });

  test('Comments reads the Brain’s permission and invites the first comment', async () => {
    renderPanel('comments');
    await screen.findByRole('region', { name: 'Comments' });

    finishSetup();

    expect(await screen.findByText(COMMENT_INVITATION)).toBeTruthy();
    expect(permissionReads).toBe(1);
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
  });
});
