import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import { docNavigationTarget } from '@/components/navigation-targets';
import { BaseToaster } from '@/components/ui/base-toast';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { hashFromAssetPath, hashFromFolderPath } from '@/lib/doc-hash';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  consumeHashNavigationSuppression,
  recordAppShellCrashTrip,
  resetTabSessionRestoreSuppression,
} from '@/lib/tab-session-restore-suppression';
import { useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  assetTabId,
  docTabId,
  folderTabId,
  listedTabItems,
  skillFileTabId,
  tabItemKey,
} from './editor-tabs';
import {
  requestPreviewTabPromotion,
  requestPreviewTabPromotionForTab,
} from './preview-tab-promotion';

let mockCollabUrl: string | null = null;

const shownBrain = vi.hoisted(() => ({
  scope: {
    per: 'brain',
    brain: { host: 'device', brainId: '11111111-2222-4333-8444-555555555555' },
  },
}));

vi.mock('@/lib/storage-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage-scope')>()),
  brainStorageScope: () => shownBrain.scope,
}));

const TAB_SESSION_NAME = 'ok@local/11111111-2222-4333-8444-555555555555:editor-tabs-v3';

vi.doMock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: mockCollabUrl,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const mockSkillsStatus: 'idle' | 'loading' | 'ready' = 'idle';

vi.doMock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: mockSkillsStatus, data: [] }),
}));

setBrainRuntime(false);

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { documentIndexOf } = await import('./document-index');
const { __resetPageListCacheForTests, setPageListCache } = await import('./page-list-cache');
const { beginSkillRelocation, endSkillRelocation } = await import('@/lib/documents-events');

function listDocuments(documents: readonly string[]): void {
  const paths = new Set(documents.map(storedDocumentPath));
  setPageListCache({
    pages: paths,
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(paths, true),
  });
  onTestFinished(__resetPageListCacheForTests);
}

const PINNED_TAB_ID = docTabId('Pinned.md');
const OTHER_TAB_ID = docTabId('Other.md');
const THIRD_TAB_ID = docTabId('Third.md');
const PREVIEW_TAB_ID = docTabId('Preview.md');
const LICENSE_TAB_ID = assetTabId('LICENSE');
const SKILL_TAB_ID = skillFileTabId({ scope: 'project', name: 'example', path: 'SKILL.md' });
let originalFetch = globalThis.fetch;
beforeEach(() => {
  serveLocalBrainBootstrap();
  originalFetch = globalThis.fetch;
});

function persistedTabSession(
  openTabs: string[],
  pinnedTabIds: string[],
  activeTabId: string | null,
  updatedAt: string | null,
) {
  return {
    updatedAt,
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds,
        activeTabId,
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

function seedTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [PINNED_TAB_ID],
        PINNED_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedActiveOtherTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedThreeTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID, THIRD_TAB_ID],
        [],
        PINNED_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedOnlyPinnedTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID],
        [PINNED_TAB_ID],
        PINNED_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedPaneWorkspaceSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify({
      panes: [
        {
          id: 'pane-left',
          openTabs: [PINNED_TAB_ID, OTHER_TAB_ID],
          pinnedTabIds: [PINNED_TAB_ID],
          activeTabId: PINNED_TAB_ID,
          size: 50,
        },
        {
          id: 'pane-right',
          openTabs: [THIRD_TAB_ID],
          pinnedTabIds: [],
          activeTabId: THIRD_TAB_ID,
          size: 50,
        },
      ],
      focusedPaneId: 'pane-right',
      updatedAt: new Date('2026-07-23T00:00:00.000Z').toISOString(),
    }),
  );
}

function seedMixedSurfacePaneWorkspaceSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify({
      panes: [
        {
          id: 'pane-left',
          openTabs: [PINNED_TAB_ID],
          pinnedTabIds: [],
          activeTabId: PINNED_TAB_ID,
          size: 50,
        },
        {
          id: 'pane-right',
          openTabs: [OTHER_TAB_ID, SKILL_TAB_ID],
          pinnedTabIds: [],
          activeTabId: SKILL_TAB_ID,
          size: 50,
        },
      ],
      focusedPaneId: 'pane-left',
      updatedAt: new Date('2026-08-04T00:00:00.000Z').toISOString(),
    }),
  );
}

function seedCloseFallbackPaneSession(leftPinned = false) {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify({
      panes: [
        {
          id: 'pane-left',
          openTabs: [OTHER_TAB_ID],
          pinnedTabIds: leftPinned ? [OTHER_TAB_ID] : [],
          activeTabId: OTHER_TAB_ID,
          size: 50,
        },
        {
          id: 'pane-right',
          openTabs: [PINNED_TAB_ID],
          pinnedTabIds: [PINNED_TAB_ID],
          activeTabId: PINNED_TAB_ID,
          size: 50,
        },
      ],
      focusedPaneId: 'pane-right',
      updatedAt: new Date('2026-08-04T00:00:00.000Z').toISOString(),
    }),
  );
}

type MenuActionLike = 'close-active-tab-or-window' | 'new-doc';

interface EditorBridgeStub {
  bridge: OkDesktopBridge;
  fire(action: MenuActionLike): void;
}

interface DeferredSessionBridgeStub {
  bridge: OkDesktopBridge;
  resolveSession(): void;
}

function makeEditorBridgeStub(
  sessionState = persistedTabSession([], [], null, null),
): EditorBridgeStub {
  window.localStorage.setItem(TAB_SESSION_NAME, JSON.stringify(sessionState));
  const bridge = {
    config: {
      mode: 'editor',
      collabUrl: '',
      apiOrigin: '',
      projectPath: '',
      projectName: 'Test Project',
    },
    onMenuAction: () => () => {},
  } as unknown as OkDesktopBridge;

  return {
    bridge,
    fire: (action) => {
      act(() => emitLocalMenuAction(action));
    },
  };
}

function makeDeferredSessionBridgeStub(
  state: ReturnType<typeof persistedTabSession>,
): DeferredSessionBridgeStub {
  window.localStorage.setItem(TAB_SESSION_NAME, JSON.stringify(state));
  const bridge = {
    config: {
      mode: 'editor',
      collabUrl: '',
      apiOrigin: '',
      projectPath: '',
      projectName: 'Test Project',
    },
    onMenuAction: () => () => {},
  } as unknown as OkDesktopBridge;

  return {
    bridge,
    resolveSession: () => {},
  };
}

function Harness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pinned-tabs">{ctx.pinnedTabIds.join('|')}</span>
      <button type="button" onClick={() => ctx.closeTabs([PINNED_TAB_ID])}>
        Close pinned
      </button>
      <button type="button" onClick={() => ctx.closeTabs([PINNED_TAB_ID], { force: true })}>
        Force close pinned
      </button>
    </>
  );
}

function CloseActiveHarness() {
  const ctx = useDocumentContext();
  const [handled, setHandled] = useState<string>('');
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="new-tabs">{ctx.newTabIds.join('|')}</span>
      <span data-testid="active-new-tab">{ctx.activeNewTabId ?? ''}</span>
      <span data-testid="pane-state">
        {ctx.panes
          .map(
            (pane) =>
              `${pane.id}:${pane.openTabs.join(',')}:${pane.newTabIds.join(',')}:${pane.activeTabId ?? pane.activeNewTabId ?? ''}`,
          )
          .join('|')}
      </span>
      <span data-testid="close-handled">{handled}</span>
      <button type="button" onClick={() => ctx.openNewTab()}>
        Open new
      </button>
      <button type="button" onClick={() => ctx.openNewTabInPane('pane-left')}>
        Open new in left
      </button>
      <button type="button" onClick={() => ctx.focusPane('pane-right')}>
        Focus right
      </button>
      <button type="button" onClick={() => ctx.openDocument('Other.md')}>
        Open other
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Other.md', documentPath: 'Other.md' },
            { disposition: 'permanent', consumeActiveNewTab: true },
          )
        }
      >
        Replace blank with other
      </button>
      <button type="button" onClick={() => ctx.closeTab(OTHER_TAB_ID)}>
        Close other
      </button>
      <button type="button" onClick={() => ctx.closeTab(THIRD_TAB_ID)}>
        Close third
      </button>
      <button type="button" onClick={() => setHandled(String(ctx.closeActiveTabOrWindow()))}>
        Close active
      </button>
      <button type="button" onClick={() => ctx.reopenClosedTab()}>
        Reopen closed
      </button>
      <button type="button" onClick={() => ctx.openTarget({ kind: 'skills', target: 'skills' })}>
        Resolve skills hub
      </button>
      <button
        type="button"
        onClick={() => {
          const first = ctx.newTabIds[0];
          if (first) ctx.activateNewTabInPane(ctx.focusedPaneId, first);
        }}
      >
        Activate first new tab
      </button>
    </>
  );
}

function HiddenEditorRevealHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <button
        type="button"
        onClick={() =>
          ctx.openTargetTransition({ kind: 'skills', target: 'skills' }, { deliberate: false })
        }
      >
        Sync skills
      </button>
      <button type="button" onClick={() => ctx.clearTarget()}>
        Clear target
      </button>
      <button type="button" onClick={() => ctx.openBlobRunner()}>
        Blob run
      </button>
    </>
  );
}

function BridgeHiddenEditorRevealHarness({ bridge }: { bridge: OkDesktopBridge }) {
  useLayoutEffect(() => {
    window.okDesktop = bridge;
    return () => {
      delete window.okDesktop;
    };
  }, [bridge]);
  return <HiddenEditorRevealHarness />;
}

function hideEditorAndRecordRequests(): PaneVisibilityRequest[] {
  const requests: PaneVisibilityRequest[] = [];
  paneVisibilityStore.subscribeRequests((request) => requests.push(request));
  paneVisibilityStore.publish({
    editor: { open: false, onScreen: false },
    agents: null,
    terminal: null,
  });
  return requests;
}

function EditorMenuHold() {
  useWithholdEditorMenu(true);
  return null;
}

function BridgeCloseActiveHarness({ bridge }: { bridge: OkDesktopBridge }) {
  useLayoutEffect(() => {
    window.okDesktop = bridge;
    return () => {
      delete window.okDesktop;
    };
  }, [bridge]);
  return <CloseActiveHarness />;
}

function OpenPreviewDuringRestoreHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="preview-tab">
        {[...ctx.previewTabIdsByPane.values()].map((tabId) => tabId ?? '').join('|')}
      </span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Preview.md', documentPath: 'Preview.md' },
            { disposition: 'preview', consumeActiveNewTab: true },
          )
        }
      >
        Open preview
      </button>
    </>
  );
}

function PaneWorkspaceHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="pane-count">{ctx.panes.length}</span>
      <span data-testid="stored-pane-count">{ctx.workspace.panes.length}</span>
      <span data-testid="focused-pane">{ctx.focusedPaneId}</span>
      <span data-testid="active-pane-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="pane-tabs">
        {ctx.panes.map((pane) => `${pane.id}:${pane.openTabs.join(',')}`).join('|')}
      </span>
      <span data-testid="pane-visible-tabs">
        {ctx.panes
          .map((pane) => `${pane.id}:${(ctx.visibleTabIdsByPane.get(pane.id) ?? []).join(',')}`)
          .join('|')}
      </span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button type="button" onClick={() => ctx.focusPane('pane-left')}>
        Focus left
      </button>
      <button type="button" onClick={() => ctx.focusPane('pane-right')}>
        Focus right
      </button>
      <button type="button" onClick={() => ctx.activateTabInPane('pane-files', PINNED_TAB_ID)}>
        Activate file surface
      </button>
      <button type="button" onClick={() => ctx.activateTabInPane('pane-skills', SKILL_TAB_ID)}>
        Activate skill surface
      </button>
      <button type="button" onClick={() => ctx.activateTabInPane('pane-left', OTHER_TAB_ID)}>
        Activate other in left
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Third.md', documentPath: 'Third.md' },
            { disposition: 'permanent', consumeActiveNewTab: true },
          )
        }
      >
        Open existing third
      </button>
      <button type="button" onClick={() => ctx.splitTab(OTHER_TAB_ID, 'pane-left', 'right')}>
        Split other
      </button>
      <button type="button" onClick={() => ctx.closeTabInPane('pane-left', OTHER_TAB_ID)}>
        Close other in left
      </button>
      <button type="button" onClick={() => ctx.openNewTabInPane('pane-left')}>
        Open blank in left
      </button>
      <button
        type="button"
        onClick={() => {
          const newTabId = ctx.panes.find((pane) => pane.id === 'pane-left')?.newTabIds[0];
          if (!newTabId) return;
          ctx.reorderTabsInPane('pane-left', [PINNED_TAB_ID, newTabId, OTHER_TAB_ID], newTabId);
        }}
      >
        Interleave blank in left
      </button>
      <button type="button" onClick={() => ctx.moveTabToPane(THIRD_TAB_ID, 'pane-left', 2)}>
        Move third into visible slot
      </button>
      <button type="button" onClick={() => ctx.reopenClosedTab()}>
        Reopen pane tab
      </button>
    </>
  );
}

function ProviderHarness({ children }: { children: ReactNode }) {
  return <DocumentProvider>{children}</DocumentProvider>;
}

function PreviewEditHarness() {
  const ctx = useDocumentContext();
  const openPreview = (documentPath: string) =>
    ctx.openTarget(
      { kind: 'doc', target: documentPath, documentPath },
      { disposition: 'preview', consumeActiveNewTab: false },
    );
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pool-docs">
        {ctx.poolEntries
          .map((entry) => entry.documentPath)
          .sort()
          .join('|')}
      </span>
      <span data-testid="preview-tab">
        {[...ctx.previewTabIdsByPane.values()].map((tabId) => tabId ?? '').join('|')}
      </span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button type="button" onClick={() => openPreview('First.md')}>
        Preview first
      </button>
      <button type="button" onClick={() => openPreview('Second.md')}>
        Preview second
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'asset', target: 'LICENSE', assetPath: 'LICENSE', mediaKind: null },
            { disposition: 'preview', consumeActiveNewTab: false },
          )
        }
      >
        Preview asset
      </button>
    </>
  );
}

describe('DocumentContext preview-tab promotion on user edit', () => {
  afterEach(() => {
    cleanup();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  async function renderSettled() {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(
        persistedTabSession([], [], null, new Date('2026-05-13T00:00:00.000Z').toISOString()),
      ),
    );
    render(<PreviewEditHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    return userEvent.setup();
  }

  test('an edit promotes the preview tab, so the next sidebar click opens beside it', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    expect(screen.getByTestId('preview-tab').textContent).toBe(docTabId('First.md'));

    act(() => {
      requestPreviewTabPromotion('First.md');
    });
    expect(screen.getByTestId('preview-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Preview second' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${docTabId('First.md')}|${docTabId('Second.md')}`,
    );
  });

  test('without an edit the preview tab is still replaced', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    await user.click(screen.getByRole('button', { name: 'Preview second' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId('Second.md'));
  });

  test('in a cloud project, replacing a preview tab releases the replaced document, as closing its tab does', async () => {
    window.history.replaceState(null, '', '/projects/preview-release/');
    try {
      const user = await renderSettled();

      await user.click(screen.getByRole('button', { name: 'Preview first' }));
      expect(screen.getByTestId('pool-docs').textContent).toBe('First.md');

      await user.click(screen.getByRole('button', { name: 'Preview second' }));

      expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId('Second.md'));
      expect(screen.getByTestId('pool-docs').textContent).toBe('Second.md');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  test('in a local project, replacing a preview tab keeps the replaced document warm', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    await user.click(screen.getByRole('button', { name: 'Preview second' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId('Second.md'));
    expect(screen.getByTestId('pool-docs').textContent).toBe('First.md|Second.md');
  });

  test('an edit promotes the preview so the next preview keeps the edited document open', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    act(() => {
      requestPreviewTabPromotion('First.md');
    });
    await user.click(screen.getByRole('button', { name: 'Preview second' }));

    expect(screen.getByTestId('pool-docs').textContent).toBe('First.md|Second.md');
  });

  test('an edit to a document with no open tab changes nothing', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    act(() => {
      requestPreviewTabPromotion('Unopened.md');
    });

    expect(screen.getByTestId('preview-tab').textContent).toBe(docTabId('First.md'));
    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId('First.md'));
  });

  test('the listener is torn down with the provider', () => {
    const { unmount } = render(<PreviewEditHarness />, { wrapper: ProviderHarness });
    unmount();
    expect(() => requestPreviewTabPromotion('First.md')).not.toThrow();
  });

  test('a non-document preview tab promotes too, via its tab id', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview asset' }));
    expect(screen.getByTestId('preview-tab').textContent).toBe(LICENSE_TAB_ID);

    act(() => {
      requestPreviewTabPromotionForTab(LICENSE_TAB_ID);
    });
    expect(screen.getByTestId('preview-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${LICENSE_TAB_ID}|${docTabId('First.md')}`,
    );
  });
});

describe('DocumentContext tab close force contract', () => {
  afterEach(() => {
    __resetPaneVisibilityStoreForTests();
    mockCollabUrl = null;
    cleanup();
    delete window.okDesktop;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('closeTabs skips pinned tabs unless force is explicitly set', async () => {
    seedTabSession();
    render(<Harness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(PINNED_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close pinned' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Force close pinned' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe('');
  });

  test('closing a tab waits for unfinished comment persistence before unmounting it', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });
    let finish!: () => void;
    const unregister = registerCommentDraftFlush(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = resolve;
      return promise;
    });
    try {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Close active' }));
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      await act(async () => {
        finish();
      });
      expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);
    } finally {
      unregister();
    }
  });

  test('failed comment persistence can block a tab close', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });
    const unregister = registerCommentDraftFlush(async () => {
      throw new Error('quota');
    });
    try {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Close active' }));
      const asked = await waitFor(() => {
        const [request] = currentLeaveRequests();
        if (request === undefined) throw new Error('no leave request');
        return request;
      });
      expect(asked.title).toBe("Couldn't save your unfinished comment");
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);

      await act(async () => {
        asked.stay.run();
      });

      expect(currentLeaveRequests()).toEqual([]);
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    } finally {
      unregister();
      resetLeaveRequestsForTests();
    }
  });

  test('closeActiveTabOrWindow closes one active tab and reports the menu action handled', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('true');
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);
  });

  test('reopenClosedTab restores the most recently closed tab and activates it', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
  });

  test('reopenClosedTab skips already-open entries and continues to the next closed tab', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedThreeTabSession();
    listDocuments([OTHER_TAB_ID]);
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close third' }));
    await user.click(screen.getByRole('button', { name: 'Close other' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Open other' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
    expect(window.location.hash).toBe('#/Other.md');

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${PINNED_TAB_ID}|${OTHER_TAB_ID}|${THIRD_TAB_ID}`,
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(THIRD_TAB_ID);
  });

  test('reopenClosedTab ignores closed new-tab placeholders', async () => {
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new' }));
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));

    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');
  });

  test('permanent navigation consumes a blank tab when the target is already open', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new' }));
    expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');

    await user.click(screen.getByRole('button', { name: 'Replace blank with other' }));

    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
  });

  test('closeActiveTabOrWindow skips active pinned tab and closes the next visible unpinned tab', async () => {
    seedTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('true');
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);
  });

  test('closeActiveTabOrWindow reports unhandled when only pinned tabs remain', async () => {
    seedOnlyPinnedTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('false');
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);
  });

  test('closeActiveTabOrWindow closes an active new tab before falling back to the window', async () => {
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new' }));

    expect(screen.getByTestId('new-tabs').textContent).toBe('new-tab:1');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');

    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('true');
    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');
  });

  test('closing the last document tab leaves no tab rather than a blank one', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-tab').textContent).toBe('');
    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');
  });

  test('closeActiveTabOrWindow reports unhandled when no visible tabs remain', async () => {
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('false');
    expect(screen.getByTestId('open-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-tab').textContent).toBe('');
  });

  test('closeActiveTabOrWindow falls back to an unpinned tab in another pane', async () => {
    seedCloseFallbackPaneSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('true');
    expect(screen.getByTestId('pane-state').textContent).toBe(
      `pane-right:${PINNED_TAB_ID}::${PINNED_TAB_ID}`,
    );
  });

  test('closeActiveTabOrWindow reports unhandled when every pane contains only pinned tabs', async () => {
    seedCloseFallbackPaneSession(true);
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('false');
    expect(screen.getByTestId('pane-state').textContent).toContain(
      `pane-left:${OTHER_TAB_ID}::${OTHER_TAB_ID}`,
    );
    expect(screen.getByTestId('pane-state').textContent).toContain(
      `pane-right:${PINNED_TAB_ID}::${PINNED_TAB_ID}`,
    );
  });

  test('closeActiveTabOrWindow prefers a blank tab when falling back to another pane', async () => {
    seedCloseFallbackPaneSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new in left' }));
    await user.click(screen.getByRole('button', { name: 'Focus right' }));
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('close-handled').textContent).toBe('true');
    expect(screen.getByTestId('pane-state').textContent).toContain(
      `pane-left:${OTHER_TAB_ID}::${OTHER_TAB_ID}`,
    );
    expect(screen.getByTestId('pane-state').textContent).not.toContain('new-tab:1');
  });

  test('with the editor hidden, Close Tab asks it to show first', async () => {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeCloseActiveHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    const requests = hideEditorAndRecordRequests();

    stub.fire('close-active-tab-or-window');

    expect(requests).toEqual([{ pane: 'editor', open: true }]);
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
  });

  test('a non-deliberate skills sync leaves a hidden editor hidden, while Blob Run shows it', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    render(<HiddenEditorRevealHarness />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    const requests = hideEditorAndRecordRequests();

    act(() => screen.getByRole('button', { name: 'Sync skills' }).click());
    expect(requests).toEqual([]);

    act(() => screen.getByRole('button', { name: 'Blob run' }).click());
    expect(requests).toEqual([{ pane: 'editor', open: true }]);
  });

  test('clearing the target over restored tabs leaves a hidden editor hidden', async () => {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeHiddenEditorRevealHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    const requests = hideEditorAndRecordRequests();

    act(() => screen.getByRole('button', { name: 'Clear target' }).click());

    expect(requests).toEqual([]);
  });

  test('desktop close-active-tab-or-window action closes tabs before closing the editor window', async () => {
    seedActiveOtherTabSession();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );

    render(<BridgeCloseActiveHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);

    stub.fire('close-active-tab-or-window');

    expect(closeSpy).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);

    cleanup();
    delete window.okDesktop;
    window.localStorage.clear();

    const emptyStub = makeEditorBridgeStub();
    render(<BridgeCloseActiveHarness bridge={emptyStub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));

    emptyStub.fire('close-active-tab-or-window');

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('open-tabs').textContent).toBe('');
    closeSpy.mockRestore();
  });

  test('desktop close-active-tab-or-window leaves the tabs and the window alone while a dialog over the editor holds its menu', async () => {
    seedActiveOtherTabSession();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(
      <>
        <BridgeCloseActiveHarness bridge={stub.bridge} />
        <EditorMenuHold />
      </>,
      { wrapper: ProviderHarness },
    );
    await new Promise((r) => setTimeout(r, 0));

    stub.fire('close-active-tab-or-window');

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(closeSpy).not.toHaveBeenCalled();
    closeSpy.mockRestore();
  });
});

const REORDER_A = docTabId('A');
const REORDER_B = docTabId('B');
const REORDER_C = docTabId('C');

function seedReorderSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [REORDER_A, REORDER_B, REORDER_C],
        [REORDER_A],
        REORDER_A,
        new Date('2026-05-16T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function ReorderHarness({
  newOrder,
  draggedTabId,
}: {
  newOrder: readonly string[];
  draggedTabId: string;
}) {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pinned-tabs">{ctx.pinnedTabIds.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <button type="button" onClick={() => ctx.reorderTabs(newOrder, draggedTabId)}>
        Reorder
      </button>
    </>
  );
}

describe('DocumentContext reorderTabs — order + drag-mutable pin', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('dragging the lone pinned tab out of the pinned zone unpins it (wired end-to-end)', async () => {
    seedReorderSession();
    render(
      <ReorderHarness newOrder={[REORDER_B, REORDER_A, REORDER_C]} draggedTabId={REORDER_A} />,
      {
        wrapper: ProviderHarness,
      },
    );

    expect(screen.getByTestId('pinned-tabs').textContent).toBe(REORDER_A);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reorder' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${REORDER_B}|${REORDER_A}|${REORDER_C}`,
    );
    expect(screen.getByTestId('visible-tabs').textContent).toBe(
      `${REORDER_B}|${REORDER_A}|${REORDER_C}`,
    );
    expect(screen.getByTestId('pinned-tabs').textContent).toBe('');
  });

  test('dragging an unpinned tab into the pinned zone pins it; non-dragged tabs keep state', async () => {
    seedReorderSession();
    render(
      <ReorderHarness newOrder={[REORDER_C, REORDER_A, REORDER_B]} draggedTabId={REORDER_C} />,
      {
        wrapper: ProviderHarness,
      },
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reorder' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${REORDER_C}|${REORDER_A}|${REORDER_B}`,
    );
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(`${REORDER_C}|${REORDER_A}`);
  });

  test('reorderTabs is a no-op when the supplied order matches the current order', async () => {
    seedReorderSession();
    render(
      <ReorderHarness newOrder={[REORDER_A, REORDER_B, REORDER_C]} draggedTabId={REORDER_A} />,
      {
        wrapper: ProviderHarness,
      },
    );

    const beforeOpen = screen.getByTestId('open-tabs').textContent;
    const beforePinned = screen.getByTestId('pinned-tabs').textContent;
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reorder' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(beforeOpen);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(beforePinned);
  });

  test('reorderTabs commits a new-tab-placeholder reorder among doc-tabs (QA-024)', async () => {
    seedReorderSession();
    function NewTabReorderHarness() {
      const ctx = useDocumentContext();
      return (
        <>
          <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
          <button
            type="button"
            onClick={() => {
              ctx.openNewTab();
            }}
          >
            New tab
          </button>
          <button
            type="button"
            onClick={() => {
              const visible = ctx.visibleTabIds;
              const newTabId = ctx.newTabIds[0];
              if (!newTabId) return;
              const next = visible.filter((id) => id !== newTabId);
              next.splice(1, 0, newTabId);
              ctx.reorderTabs(next, newTabId);
            }}
          >
            Move new-tab to middle
          </button>
        </>
      );
    }
    render(<NewTabReorderHarness />, { wrapper: ProviderHarness });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New tab' }));
    const beforeReorder = screen.getByTestId('visible-tabs').textContent ?? '';
    const beforeParts = beforeReorder.split('|');
    expect(beforeParts).toEqual([REORDER_A, REORDER_B, REORDER_C, beforeParts[3] ?? '']);
    const newTabId = beforeParts[3];
    expect(newTabId).toMatch(/^new-tab:/);
    await user.click(screen.getByRole('button', { name: 'Move new-tab to middle' }));
    const afterParts = (screen.getByTestId('visible-tabs').textContent ?? '').split('|');
    expect(afterParts).toEqual([REORDER_A, newTabId, REORDER_B, REORDER_C]);
  });

  test('reorderTabs defensively appends any open tab the caller forgot to include', async () => {
    seedReorderSession();
    render(<ReorderHarness newOrder={[REORDER_C, REORDER_A]} draggedTabId={REORDER_B} />, {
      wrapper: ProviderHarness,
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reorder' }));
    const tabs = screen.getByTestId('open-tabs').textContent ?? '';
    expect(tabs.split('|')).toEqual([REORDER_C, REORDER_A, REORDER_B]);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(REORDER_A);
  });
});

const COLD_START_DOC = docTabId('event_watcher.md');
const SAME_STEM_MD_TAB = docTabId('foo.md');
const SAME_STEM_MDX_TAB = docTabId('foo.mdx');

function seedColdStartSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [COLD_START_DOC],
        [],
        COLD_START_DOC,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedSameStemActiveMdxSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [SAME_STEM_MD_TAB, SAME_STEM_MDX_TAB],
        [],
        SAME_STEM_MDX_TAB,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function ColdStartSyncHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <button
        type="button"
        onClick={() =>
          ctx.syncOpenTabsWithKnownTargets({
            pages: new Set(),
            folderPaths: new Set(),
            assetPaths: new Set(),
          })
        }
      >
        Sync empty pages
      </button>
    </>
  );
}

function SameStemSyncHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <button
        type="button"
        onClick={() =>
          ctx.syncOpenTabsWithKnownTargets({
            pages: new Set(['foo.md', 'foo.mdx']),
            folderPaths: new Set(),
            assetPaths: new Set(),
          })
        }
      >
        Sync canonical page
      </button>
    </>
  );
}

describe('DocumentContext syncOpenTabsWithKnownTargets — cold-start hash preservation', () => {
  afterEach(() => {
    cleanup();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test.each([false, true])(
    'a direct URL opens the replacement while preserving a moved saved tab (moved=%s)',
    async (moved) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      window.location.hash = '#/event_watcher.md';
      const items = (docId: string) =>
        listedTabItems([
          { kind: 'document', documentPath: 'event_watcher.md', docId, path: 'event_watcher.md' },
        ]);
      const old = items('old');
      const key = old.byAddress.get(COLD_START_DOC);
      if (!key) throw new Error('Expected the saved tab to have a key');
      window.localStorage.setItem(
        TAB_SESSION_NAME,
        JSON.stringify({
          ...persistedTabSession([key], [], key, null),
          tabAddresses: { [key]: COLD_START_DOC },
        }),
      );
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const replacement = listedTabItems([
        {
          kind: 'document',
          documentPath: 'event_watcher.md',
          docId: 'replacement',
          path: 'event_watcher.md',
        },
        ...(moved
          ? [{ kind: 'document', documentPath: 'archive.md', docId: 'old', path: 'archive.md' }]
          : []),
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(moved ? ['event_watcher.md', 'archive.md'] : ['event_watcher.md']),
          folderPaths: new Set(),
          assetPaths: new Set(),
          index: documentIndexOf(
            new Set([storedDocumentPath('event_watcher.md')]),
            true,
            replacement,
          ),
        }),
      );
      expect(result.current.activeTabId).toBe(COLD_START_DOC);
      if (moved) expect(result.current.openTabs).toContain('archive.md');
      expect(
        JSON.parse(window.localStorage.getItem(TAB_SESSION_NAME) ?? '{}').panes[0].activeTabId,
      ).toBe(replacement.byAddress.get(COLD_START_DOC));
      expect(window.location.hash).toBe('#/event_watcher.md');
    },
  );

  test('promotes a pinned draft to its ID, restores it across a move and rejects a replacement at its path', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const renderTabs = () => renderHook(useDocumentContext, { wrapper: ProviderHarness });
    const first = renderTabs();
    await waitFor(() => expect(first.result.current.tabSessionLoaded).toBe(true));
    act(() => first.result.current.openDocument('draft.md'));
    act(() => first.result.current.pinTab('draft.md'));
    const targets = (documentPath: string, docId?: string) => ({
      pages: new Set([documentPath]),
      folderPaths: new Set<string>(),
      assetPaths: new Set<string>(),
      index: documentIndexOf(
        new Set(),
        true,
        listedTabItems([{ kind: 'document', documentPath, docId, path: documentPath }]),
      ),
    });
    const saved = () => JSON.parse(window.localStorage.getItem(TAB_SESSION_NAME) ?? '{}').panes[0];
    act(() => first.result.current.syncOpenTabsWithKnownTargets(targets('draft.md')));
    expect(saved().openTabs).toEqual(['draft.md']);
    act(() => first.result.current.syncOpenTabsWithKnownTargets(targets('draft.md', 'd1')));
    const key = saved().openTabs[0];
    expect(key).toContain('d1');
    expect(saved().pinnedTabIds).toEqual([key]);
    first.unmount();
    window.location.hash = '';
    const { result } = renderTabs();
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() => result.current.syncOpenTabsWithKnownTargets(targets('moved/draft.md', 'd1')));
    expect(result.current.openTabs).toEqual(['moved/draft.md']);
    expect(result.current.pinnedTabIds).toEqual(['moved/draft.md']);
    expect(saved().activeTabId).toBe(key);
    act(() => result.current.syncOpenTabsWithKnownTargets(targets('moved/draft.md', 'd2')));
    expect(result.current.openTabs).toEqual([]);
  });

  test('a reopened Brain skill stays selected when its replacement listing arrives', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const skill = '.agents/skills/triage/SKILL.md';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listSkill = (docId: string) => {
      const items = listedTabItems([
        { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
        { kind: 'document', documentPath: skill, path: skill, docId },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note.md', skill]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
    };
    const openSkill = () =>
      act(() =>
        result.current.openTarget(docNavigationTarget(skill, 'studio'), { disposition: 'preview' }),
      );

    listSkill('original');
    act(() => result.current.openDocument('note.md'));
    openSkill();
    expect(result.current.activePath).toBe(skill);
    const { activeProvider, providerPool } = result.current;
    if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
    const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
    onTestFinished(() => clearing.mockRestore());
    await act(async () => {
      activeProvider.permissionDeniedHandler('doc-deleted');
      await clearing.mock.results[0]?.value;
    });
    expect(result.current.openTabs).toEqual(['note.md']);

    openSkill();
    expect(result.current.activePath).toBe(skill);
    listSkill('returned');
    expect(result.current.activePath).toBe(skill);
    expect(result.current.documentViewOf(skill)).toBe('studio');
    expect(result.current.openTabs).toEqual(['note.md', skill]);

    listSkill('another');
    expect(result.current.openTabs).toEqual(['note.md']);
  });

  test('a resync that reuses the old listing before the replacement arrives keeps the reopened skill selected', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const skill = '.agents/skills/triage/SKILL.md';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listing = (docId: string) =>
      listedTabItems([
        { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
        { kind: 'document', documentPath: skill, path: skill, docId },
      ]);
    const sync = (items: ReturnType<typeof listedTabItems>, pages: string[]) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(pages),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
    const openSkill = () =>
      act(() =>
        result.current.openTarget(docNavigationTarget(skill, 'studio'), { disposition: 'preview' }),
      );

    const original = listing('original');
    sync(original, ['note.md', skill]);
    act(() => result.current.openDocument('note.md'));
    openSkill();
    const { activeProvider, providerPool } = result.current;
    if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
    const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
    onTestFinished(() => clearing.mockRestore());
    await act(async () => {
      activeProvider.permissionDeniedHandler('doc-deleted');
      await clearing.mock.results[0]?.value;
    });
    expect(result.current.openTabs).toEqual(['note.md']);

    openSkill();
    sync(original, ['note.md', skill, 'draft.md']);
    expect(result.current.activePath).toBe(skill);
    sync(listing('returned'), ['note.md', skill, 'draft.md']);
    expect(result.current.activePath).toBe(skill);
    expect(result.current.openTabs).toEqual(['note.md', skill]);
  });

  test('a stale listing read before the removal keeps the reopened skill selected', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const skill = '.agents/skills/triage/SKILL.md';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listSkill = (docId: string) => {
      const items = listedTabItems([
        { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
        { kind: 'document', documentPath: skill, path: skill, docId },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note.md', skill]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
    };
    const openSkill = () =>
      act(() =>
        result.current.openTarget(docNavigationTarget(skill, 'studio'), { disposition: 'preview' }),
      );

    listSkill('original');
    act(() => result.current.openDocument('note.md'));
    openSkill();
    const { activeProvider, providerPool } = result.current;
    if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
    const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
    onTestFinished(() => clearing.mockRestore());
    await act(async () => {
      activeProvider.permissionDeniedHandler('doc-deleted');
      await clearing.mock.results[0]?.value;
    });
    expect(result.current.openTabs).toEqual(['note.md']);

    openSkill();
    expect(result.current.activePath).toBe(skill);
    listSkill('original');
    expect(result.current.activePath).toBe(skill);
    listSkill('returned');
    expect(result.current.activePath).toBe(skill);
    expect(result.current.openTabs).toEqual(['note.md', skill]);
  });

  test('a skill retargeted to Global and back under the relocation hold stays selected when its returned listing arrives', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const name = 'triage';
    const skill = `.agents/skills/${name}/SKILL.md`;
    const globalSkillTab = skillFileTabId({ scope: 'global', name, path: 'SKILL.md' });
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listSkill = (docId: string) => {
      const items = listedTabItems([
        { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
        { kind: 'document', documentPath: skill, path: skill, docId },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note.md', skill]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
    };
    const followMove = (from: string, to: string) =>
      act(() =>
        result.current.remapTabIds((id) => (id === from ? to : id), { preservePreview: true }),
      );

    listSkill('original');
    act(() => result.current.openDocument('note.md'));
    act(() =>
      result.current.openTarget(docNavigationTarget(skill, 'studio'), { disposition: 'preview' }),
    );
    expect(result.current.activePath).toBe(skill);
    const { activeProvider, providerPool } = result.current;
    if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
    const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
    onTestFinished(() => clearing.mockRestore());

    beginSkillRelocation('project', name);
    try {
      await act(async () => {
        activeProvider.permissionDeniedHandler('doc-deleted');
        await clearing.mock.results[0]?.value;
      });
      expect(result.current.openTabs).toEqual(['note.md', skill]);
      followMove(skill, globalSkillTab);
    } finally {
      endSkillRelocation('project', name);
    }
    expect(result.current.openTabs).toEqual(['note.md', globalSkillTab]);

    followMove(globalSkillTab, skill);
    expect(result.current.activePath).toBe(skill);
    listSkill('returned');
    expect(result.current.activePath).toBe(skill);
    expect(result.current.openTabs).toEqual(['note.md', skill]);
  });

  test('a page renamed and undone before a listing shows the rename follows a later move after it is closed and reopened', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listPage = (documentPath: string) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note', documentPath]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'note', path: 'note.md', docId: 'note' },
              { kind: 'document', documentPath, path: `${documentPath}.md`, docId: 'plan' },
            ]),
          ),
        }),
      );
    const followMove = (from: string, to: string) =>
      act(() => result.current.remapTabIds((id) => (id === from ? to : id)));

    listPage('plan');
    act(() => result.current.openDocument('note'));
    act(() => result.current.pinTab('note'));
    act(() => result.current.openDocument('plan'));
    expect(result.current.openTabs).toEqual(['note', 'plan']);
    followMove('plan', 'renamed');
    followMove('renamed', 'plan');
    listPage('plan');
    expect(result.current.openTabs).toEqual(['note', 'plan']);

    act(() => result.current.closeTab('plan'));
    expect(result.current.openTabs).toEqual(['note']);
    act(() => result.current.reopenClosedTab());
    expect(result.current.openTabs).toEqual(['note', 'plan']);
    act(() => result.current.openDocument('note'));
    const pool = result.current.providerPool;
    const entry = pool?.entries.get('plan');
    if (!pool || !entry) throw new Error('Expected a pooled background editor');
    act(() => pool.session.suspendSubscription(entry.provider));

    listPage('archive/plan');
    expect(result.current.openTabs).toEqual(['note', 'archive/plan']);
  });

  test.each(['before', 'after', 'deleted'])(
    'reconciles a suspended background tab before or after a listing change (%s)',
    async (timing) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'notes', target: 'notes' },
          { itemId: 'first' },
        ),
      );
      act(() => result.current.pinTab('notes'));
      act(() => result.current.openDocument('other'));
      const pool = result.current.providerPool;
      const entry = pool?.entries.get('notes');
      if (!pool || !entry) throw new Error('Expected a pooled background editor');
      entry.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'first');
      const carry = vi.spyOn(pool, 'renameAndClearPersistence');
      const suspend = () => act(() => pool.session.suspendSubscription(entry.provider));
      if (timing === 'before') suspend();
      const moved = timing !== 'deleted';
      const items = listedTabItems(
        moved
          ? [{ kind: 'document', documentPath: 'moved', path: 'moved.md', docId: 'first' }]
          : [],
      );
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(moved ? ['other', 'moved'] : ['other']),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
      if (timing !== 'before') {
        expect(result.current.openTabs).toContain('notes');
        suspend();
      }
      if (moved) {
        await waitFor(() => expect(carry).toHaveBeenCalled());
        await act(() => carry.mock.results[0]?.value);
      }
      await waitFor(() =>
        expect(result.current.openTabs).toEqual(moved ? ['moved', 'other'] : ['other']),
      );
      expect(result.current.activeTabId).toBe('other');
      expect(result.current.pinnedTabIds).toEqual(moved ? ['moved'] : []);
      if (moved) expect(carry).toHaveBeenCalledWith('notes', 'moved');
      else expect(carry).not.toHaveBeenCalled();
    },
  );

  test('a second move during an edit carry leaves the tab where its edits were carried', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'notes', target: 'notes' },
        { itemId: 'first' },
      ),
    );
    act(() => result.current.openDocument('other'));
    const pool = result.current.providerPool;
    const entry = pool?.entries.get('notes');
    if (!pool || !entry) throw new Error('Expected a pooled background editor');
    entry.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'first');
    const carried: [string, string][] = [];
    const carriedPool = pool as unknown as {
      executeRenameAndClearPersistence: (from: string, to: string) => Promise<void>;
    };
    const execute = carriedPool.executeRenameAndClearPersistence.bind(pool);
    vi.spyOn(carriedPool, 'executeRenameAndClearPersistence').mockImplementation((from, to) => {
      carried.push([from, to]);
      return execute(from, to);
    });
    const sync = (movedTo: string) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['other', 'notes', movedTo]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'notes', path: 'notes.md', docId: 'second' },
              { kind: 'document', documentPath: movedTo, path: `${movedTo}.md`, docId: 'first' },
            ]),
          ),
        }),
      );
    sync('moved');
    sync('moved-again');
    await waitFor(() => expect(result.current.openTabs).toContain('moved-again'));
    await waitFor(() => expect(carried.at(-1)?.[1]).toBe('moved-again'));
    expect(carried.map(([from]) => from)).toEqual([
      'notes',
      ...carried.slice(0, -1).map(([, to]) => to),
    ]);
    expect(result.current.openTabs).not.toContain('moved');
  });

  test('two open documents that swap paths both stay open', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'alpha', target: 'alpha' },
        { itemId: 'a' },
      ),
    );
    act(() => result.current.pinTab('alpha'));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'beta', target: 'beta' },
        { itemId: 'b' },
      ),
    );
    const pool = result.current.providerPool;
    const alpha = pool?.entries.get('alpha');
    const beta = pool?.entries.get('beta');
    if (!pool || !alpha || !beta) throw new Error('Expected two pooled editors');
    alpha.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'a');
    beta.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'b');
    act(() =>
      result.current.syncOpenTabsWithKnownTargets({
        pages: new Set(['alpha', 'beta']),
        assetPaths: new Set(),
        folderPaths: new Set(),
        index: documentIndexOf(
          new Set(),
          true,
          listedTabItems([
            { kind: 'document', documentPath: 'alpha', path: 'alpha.md', docId: 'b' },
            { kind: 'document', documentPath: 'beta', path: 'beta.md', docId: 'a' },
          ]),
        ),
      }),
    );
    await waitFor(() => expect(result.current.pinnedTabIds).toEqual(['beta']));
    expect([...result.current.openTabs].sort()).toEqual(['alpha', 'beta']);
    expect(result.current.activeTabId).toBe('alpha');
  });

  test.each(['during', 'after', 'replaced again'])(
    'a move and replacement follows the original ID through lineage recovery (%s)',
    async (when) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'notes', target: 'notes' },
          { itemId: 'first' },
        ),
      );
      const pool = result.current.providerPool;
      const entry = pool?.entries.get('notes');
      if (!pool || !entry) throw new Error('Expected a pooled editor');
      act(() => {
        entry.provider.permissionDeniedHandler('doc-lineage-mismatch');
      });
      if (when !== 'during')
        await waitFor(() => {
          expect(pool.getActivePath()).toBe('notes');
          expect(pool.getActive()).not.toBe(entry);
        });
      const replacement = when === 'replaced again' ? 'elsewhere' : 'notes';
      if (when === 'replaced again') {
        const reopened = pool.getActive();
        if (!reopened) throw new Error('Expected the replacement editor');
        reopened.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'second');
      }
      const items = listedTabItems([
        { kind: 'document', documentPath: replacement, path: `${replacement}.md`, docId: 'second' },
        { kind: 'document', documentPath: 'moved', path: 'moved.md', docId: 'first' },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set([replacement, 'moved']),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
      if (when === 'during') await act(async () => pool.closeAndClearPersistence('notes'));
      expect(result.current.openTabs).toEqual(['moved']);
      expect(result.current.activeTabId).toBe('moved');
      expect(pool.getActivePath()).toBe('moved');
    },
  );

  test('the first listing waits for a background editor opened from the sidebar to receive its move redirect', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'notes', target: 'notes' },
        { itemId: 'first' },
      ),
    );
    act(() =>
      result.current.openTarget(
        { kind: 'folder', folderPath: 'folder', target: 'folder' },
        { itemId: 'second' },
      ),
    );
    const targets = {
      pages: new Set(['moved']),
      assetPaths: new Set<string>(),
      folderPaths: new Set(['folder']),
      index: documentIndexOf(
        new Set(),
        true,
        listedTabItems([
          { kind: 'document', documentPath: 'moved', docId: 'first', path: 'moved.md' },
          { kind: 'folder', path: 'folder', folderId: 'second' },
        ]),
      ),
    };
    act(() => result.current.syncOpenTabsWithKnownTargets(targets));
    expect(result.current.openTabs).toContain('notes');
    act(() =>
      result.current.syncOpenTabsWithKnownTargets({
        ...targets,
        pages: new Set(['moved', 'another']),
      }),
    );
    expect(result.current.openTabs).toContain('notes');
  });

  test.each(['archive', 'docs'])(
    'a sidebar click on %s during a move keeps the pin and tab identity on the original folder',
    async (selected) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      function sync(paths: string[]) {
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(),
            assetPaths: new Set(),
            folderPaths: new Set(paths),
            index: documentIndexOf(
              new Set(),
              true,
              listedTabItems(paths.map((path, i) => ({ kind: 'folder', path, folderId: `f${i}` }))),
            ),
          }),
        );
      }
      sync(['docs']);
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: 'docs', folderPath: 'docs' },
          { itemId: 'f0' },
        ),
      );
      act(() => result.current.pinTab(folderTabId('docs')));
      const firstMount = result.current.tabMountKeys?.get(folderTabId('docs'));
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: selected, folderPath: selected },
          { itemId: selected === 'docs' ? 'f1' : 'f0' },
        ),
      );
      expect(new Set(result.current.tabMountKeys?.values()).size).toBe(
        result.current.openTabs.length,
      );
      sync(['archive', 'docs']);
      expect(result.current.pinnedTabIds).toEqual([folderTabId('archive')]);
      expect(result.current.tabMountKeys?.get(folderTabId('archive'))).toBe(firstMount);
      expect(result.current.activeTabId).toBe(folderTabId(selected));
      expect(result.current.openTabs).toEqual(
        selected === 'docs'
          ? [folderTabId('archive'), folderTabId('docs')]
          : [folderTabId('archive')],
      );
    },
  );

  describe('a sidebar click on a reused folder path while the original folder moves', () => {
    async function renderMovingFolder() {
      mockCollabUrl = 'ws://localhost:1/collab';
      const rendered = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      const { result } = rendered;
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const sync = (paths: string[]) =>
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(['other']),
            assetPaths: new Set(),
            folderPaths: new Set(paths),
            index: documentIndexOf(
              new Set(),
              true,
              listedTabItems(paths.map((path, i) => ({ kind: 'folder', path, folderId: `f${i}` }))),
            ),
          }),
        );
      sync(['docs']);
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: 'docs', folderPath: 'docs' },
          { itemId: 'f0' },
        ),
      );
      act(() => result.current.pinTab(folderTabId('docs')));
      return { result, sync };
    }
    const replacement = { kind: 'folder', target: 'docs', folderPath: 'docs' } as const;

    test('opens the replacement once a later listing confirms it, even when that listing moves no tab', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      sync(['archive']);
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([folderTabId('archive'), folderTabId('docs')]);
      expect(result.current.pinnedTabIds).toEqual([folderTabId('archive')]);
    });

    test('reopening the clicked address from the URL does not supersede the click', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openDocument('other'));
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      act(() => result.current.openTargetTransition(replacement, { preserveActiveTarget: true }));
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([
        folderTabId('archive'),
        'other',
        folderTabId('docs'),
      ]);
    });

    test('a later navigation supersedes the click while it waits for its listing', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      act(() => result.current.openDocument('other'));
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe('other');
      expect(result.current.openTabs).toEqual([folderTabId('archive'), 'other']);
    });

    test('opens the replacement as a preview when the click asked for one', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'other', target: 'other' },
          { disposition: 'preview' },
        ),
      );
      act(() =>
        result.current.openTarget(replacement, {
          itemId: 'f1',
          disposition: 'preview',
          consumeActiveNewTab: true,
        }),
      );
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([folderTabId('archive'), folderTabId('docs')]);
      expect([...(result.current.previewTabIdsByPane?.values() ?? [])]).toEqual([
        folderTabId('docs'),
      ]);
    });
  });

  test('an explicit folder selection uses the sidebar ID when the recursive listing still has the old folder', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    function sync(paths: string[]) {
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(),
          assetPaths: new Set(),
          folderPaths: new Set(paths),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems(paths.map((path, i) => ({ kind: 'folder', path, folderId: `f${i}` }))),
          ),
        }),
      );
    }
    sync(['docs']);
    act(() =>
      result.current.openTarget(
        { kind: 'folder', folderPath: 'docs', target: 'docs' },
        { itemId: 'f1' },
      ),
    );
    sync(['archive', 'docs']);
    expect(result.current.activeTabId).toBe(folderTabId('docs'));
  });

  test('when a deleted image is replaced, the URL follows focus to the remaining folder tab', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    window.location.hash = hashFromAssetPath('logo.png');
    const original = [folderTabId('docs'), assetTabId('logo.png')];
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(persistedTabSession(original, [], original[1], null)),
    );
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    for (const id of ['one', 'two'])
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(),
          folderPaths: new Set(['docs']),
          assetPaths: new Set(['logo.png']),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'folder', path: 'docs', folderId: 'folder' },
              { kind: 'asset', path: 'logo.png', assetId: id },
            ]),
          ),
        }),
      );
    expect(result.current.activeTabId).toBe(original[0]);
    expect(window.location.hash).toBe(hashFromFolderPath('docs'));
  });

  test('a delayed folder deletion leaves a replacement tab open after cleanup', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const folder = { kind: 'folder', folderPath: 'notes/old', target: 'notes/old' } as const;
    const tab = folderTabId(folder.folderPath);
    act(() => result.current.openTarget(folder, { itemId: 'before' }));
    const pool = result.current.providerPool;
    if (!pool) throw new Error('Expected a pool');
    const clear = Promise.withResolvers<void>();
    vi.spyOn(pool, 'closeAndClearPersistence').mockReturnValueOnce(clear.promise);
    const deletion = result.current.reconcileLocalRemoval({
      tabMountKeys: result.current.tabMountKeys,
      tabIdsToClose: [tab],
      documentPathsToClear: ['notes/closed'],
    });
    act(() => result.current.closeTab(tab));
    act(() => result.current.openTarget(folder, { itemId: 'after' }));
    await act(async () => {
      clear.resolve();
      await deletion;
    });
    expect(result.current.openTabs).toContain(tab);
    expect(result.current.activeTabId).toBe(tab);
  });

  test('a delayed page deletion keeps a different page opened at its path and closes the deleted page opened meanwhile', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const page = (documentPath: string) =>
      ({ kind: 'doc', documentPath, target: documentPath }) as const;
    act(() => result.current.openTarget(page('notes/replaced'), { itemId: 'deleted' }));
    const tabMountKeys = result.current.tabMountKeys;
    act(() => result.current.closeTab('notes/replaced'));
    act(() => result.current.openTarget(page('notes/replaced'), { itemId: 'replacement' }));
    act(() => result.current.openTarget(page('notes/reopened'), { itemId: 'reopened' }));
    const pool = result.current.providerPool;
    if (!pool) throw new Error('Expected a pool');
    const replacement = pool.entries.get('notes/replaced');
    expect(replacement).toBeDefined();
    const clear = vi.spyOn(pool, 'closeAndClearPersistence');
    await act(() =>
      result.current.reconcileLocalRemoval({
        tabMountKeys,
        itemKeys: new Map([
          ['notes/replaced', tabItemKey('notes/replaced', 'deleted')],
          ['notes/reopened', tabItemKey('notes/reopened', 'reopened')],
        ]),
        tabIdsToClose: ['notes/replaced', 'notes/reopened'],
        documentPathsToClear: ['notes/replaced', 'notes/reopened'],
      }),
    );
    expect(clear.mock.calls.map(([documentPath]) => documentPath)).toEqual(['notes/reopened']);
    expect(pool.entries.get('notes/replaced')).toBe(replacement);
    expect(result.current.openTabs).toEqual(['notes/replaced']);
  });

  test('open folder and asset tabs follow their IDs when their old paths are reused', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const original = [folderTabId('docs'), assetTabId('docs/art.png')];
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(persistedTabSession(original, [], original[1], null)),
    );
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    function sync(paths: string[]) {
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(),
          folderPaths: new Set(paths),
          assetPaths: new Set(paths.map((path) => `${path}/art.png`)),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems(
              paths.flatMap((path, i) => [
                { kind: 'folder', path, folderId: `f${i}` },
                { kind: 'asset', path: `${path}/art.png`, assetId: `a${i}` },
              ]),
            ),
          ),
        }),
      );
    }
    sync(['docs']);
    sync(['moved', 'docs']);
    expect(result.current.openTabs).toEqual([folderTabId('moved'), assetTabId('moved/art.png')]);
    expect(result.current.activeTabId).toBe(assetTabId('moved/art.png'));
    sync([]);
    expect(result.current.openTabs).toEqual([]);
  });

  test('a sync against transiently-empty pages keeps the hash-targeted doc (no empty-state splash)', async () => {
    seedColdStartSession();
    window.location.hash = '#/event_watcher.md';
    render(<ColdStartSyncHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(COLD_START_DOC);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Sync empty pages' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(COLD_START_DOC);
    expect(window.location.hash).toBe('#/event_watcher.md');
  });

  test('same-stem md and mdx tabs survive a sync that lists each file under its own name', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedSameStemActiveMdxSession();
    listDocuments(['foo.md', 'foo.mdx']);
    window.location.hash = '#/foo.mdx';
    render(<SameStemSyncHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${SAME_STEM_MD_TAB}|${SAME_STEM_MDX_TAB}`,
    );
    await waitFor(() => {
      expect(screen.getByTestId('active-tab').textContent).toBe(SAME_STEM_MDX_TAB);
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Sync canonical page' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${SAME_STEM_MD_TAB}|${SAME_STEM_MDX_TAB}`,
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(SAME_STEM_MDX_TAB);
    expect(window.location.hash).toBe('#/foo.mdx');
  });
});

describe('DocumentContext repeat-crash recovery notice', () => {
  const RECOVERY_NOTICE = /last open document couldn't be restored/i;

  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
    resetTabSessionRestoreSuppression();
    consumeHashNavigationSuppression();
  });

  function renderWithToaster() {
    renderWithI18n(
      <>
        <BaseToaster />
        <DocumentProvider>
          <PaneWorkspaceHarness />
        </DocumentProvider>
      </>,
    );
  }

  test('tells the user the last document could not be restored when a repeat crash suppresses the bridge session', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    renderWithToaster();

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(screen.getByTestId('active-pane-tab').textContent).toBe('');
    await screen.findByText(RECOVERY_NOTICE);
  });

  test('shows no notice when the bridge session restores normally', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;

    renderWithToaster();

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    });
    expect(screen.queryByText(RECOVERY_NOTICE)).toBeNull();
  });
});

describe('DocumentContext tab restore', () => {
  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
    resetTabSessionRestoreSuppression();
    consumeHashNavigationSuppression();
  });

  test('suppresses the synchronous web session restore after a repeat app-shell crash', () => {
    seedActiveOtherTabSession();
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('active-tab').textContent).toBe('');
    expect(screen.getByTestId('open-tabs').textContent).toBe('');
  });

  test('restores the web session on a first crash trip', () => {
    seedActiveOtherTabSession();
    recordAppShellCrashTrip(new Error('first crash'));

    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
  });

  test('a suppressed recovery leaves the stored session intact while the workspace is empty', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    const storedBefore = window.localStorage.getItem(TAB_SESSION_NAME);
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(window.localStorage.getItem(TAB_SESSION_NAME)).toBe(storedBefore);
  });

  test('opening a tab after a suppressed web recovery does not overwrite the stored session', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    seedTabSession();
    const storageKey = TAB_SESSION_NAME;
    const storedBefore = window.localStorage.getItem(storageKey);
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open existing third' }));

    await waitFor(() => {
      expect(screen.getByTestId('pane-tabs').textContent).toContain(THIRD_TAB_ID);
    });
    const storedAfter = window.localStorage.getItem(storageKey);
    expect(storedAfter).toBe(storedBefore);
    const parsed = JSON.parse(storedAfter ?? '{}');
    expect(parsed.panes[0].openTabs).toEqual([PINNED_TAB_ID, OTHER_TAB_ID]);
    expect(parsed.panes[0].pinnedTabIds).toEqual([PINNED_TAB_ID]);
  });

  test('restores the desktop session before collaboration identity resolves', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeDeferredSessionBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('session-loaded').textContent).toBe('false');
    act(() => {
      stub.resolveSession();
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    });
  });

  test('a tab restored on this computer behind open brain settings leaves them open in one history entry, and Back closes them', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeDeferredSessionBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    const original = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', original));
    const { pathname } = window.location;
    window.history.pushState({}, '', `${pathname}?settings=preferences`);
    listDocuments([OTHER_TAB_ID]);
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    act(() => {
      stub.resolveSession();
    });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(window.location.hash).not.toBe('');
    });
    expect(window.location.search).toBe('?settings=preferences');

    window.history.back();

    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(window.location.pathname).toBe(pathname);
    expect(window.location.search).toBe('');
  });

  test('suppresses the desktop bridge session restore after a repeat app-shell crash', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(screen.getByTestId('active-pane-tab').textContent).toBe('');
  });

  test('a later mount with no new crash trips restores the session the recovery suppressed', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    const first = render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(first.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(first.getByTestId('active-pane-tab').textContent).toBe('');
    first.unmount();

    const second = render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(second.getByTestId('session-loaded').textContent).toBe('true');
      expect(second.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    });
  });

  test('a retained pane focus callback does not reopen the previous tab after root navigation', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    seedActiveOtherTabSession();
    let current: ReturnType<typeof useDocumentContext> | undefined;
    function NavigationHarness() {
      const context = useDocumentContext();
      useLayoutEffect(() => {
        current = context;
      });
      return <span data-testid="session-loaded">{String(context.tabSessionLoaded)}</span>;
    }
    render(<NavigationHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const navigation = current;
    if (!navigation) throw new Error('Navigation context is missing');
    const retainedFocus = navigation.focusPane;
    act(() => {
      window.history.replaceState(null, '', '#/');
      navigation.openTarget({ kind: 'folder', target: '', folderPath: '' });
      retainedFocus(navigation.focusedPaneId);
    });
    expect(window.location.hash).toBe('#/');
    expect(current?.activeTarget).toEqual({ kind: 'folder', target: '', folderPath: '' });
  });

  test.each([
    ['#/foo.mdx', '#/foo.mdx'],
    ['#/foo', '#/foo'],
  ])(
    'restoring a same-stem mdx tab at the address %s leaves the address at %s',
    async (address, after) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
      seedSameStemActiveMdxSession();
      listDocuments(['foo.md', 'foo.mdx']);
      window.location.hash = address;

      render(<CloseActiveHarness />, { wrapper: ProviderHarness });

      await waitFor(() => {
        expect(screen.getByTestId('active-tab').textContent).toBe(SAME_STEM_MDX_TAB);
      });
      expect(window.location.hash).toBe(after);
    },
  );

  test('keeps a preview marker when a sidebar preview opens before session restore resolves', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const stub = makeDeferredSessionBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    window.location.hash = '#/Other.md';

    render(<OpenPreviewDuringRestoreHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open preview' }));
    expect(screen.getByTestId('preview-tab').textContent).toBe(PREVIEW_TAB_ID);

    act(() => {
      stub.resolveSession();
    });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(screen.getByTestId('preview-tab').textContent).toBe(PREVIEW_TAB_ID);
    });
  });

  test('keeps a new tab active when session restore resolves afterward', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const stub = makeDeferredSessionBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    window.location.hash = '#/Other.md';

    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new' }));
    expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');

    act(() => {
      stub.resolveSession();
    });

    await waitFor(() => {
      expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');
      expect(screen.getByTestId('active-tab').textContent).toBe('');
    });
  });
});

describe('DocumentContext pane workspace', () => {
  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('restores pane membership and projects the focused pane through compatibility globals', async () => {
    seedPaneWorkspaceSession();
    listDocuments([OTHER_TAB_ID]);
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('pane-count').textContent).toBe('2');
    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(THIRD_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Activate other in left' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-left');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(window.location.hash).toBe('#/Other.md');
  });

  test('activates the first tab when a reloaded pane has no valid active tab', () => {
    seedPaneWorkspaceSession();
    const storageKey = TAB_SESSION_NAME;
    const session = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}');
    session.panes[1].activeTabId = 'missing';
    window.localStorage.setItem(storageKey, JSON.stringify(session));
    window.location.hash = '#/not-open';

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(THIRD_TAB_ID);
  });

  test('focuses the owning pane instead of duplicating an already-open target', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Focus left' }));
    await user.click(screen.getByRole('button', { name: 'Open existing third' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(THIRD_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent?.match(/Third/g)).toHaveLength(1);
  });

  test('splits a tab into a focused pane without duplicating its target', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Split other' }));

    expect(screen.getByTestId('pane-count').textContent).toBe('3');
    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-1');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent?.match(/Other/g)).toHaveLength(1);
  });

  test('shows file and skill tabs together across panes', async () => {
    seedMixedSurfacePaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const visible = () => screen.getByTestId('pane-visible-tabs').textContent ?? '';
    expect(visible()).toContain(PINNED_TAB_ID);
    expect(visible()).toContain(SKILL_TAB_ID);
    expect(screen.getByTestId('pane-count').textContent).toBe('2');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Focus right' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(visible()).toContain(PINNED_TAB_ID);
    expect(visible()).toContain(SKILL_TAB_ID);
  });

  test('maps a cross-pane visible drop slot around a blank tab to regular-tab order', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open blank in left' }));
    await user.click(screen.getByRole('button', { name: 'Interleave blank in left' }));
    await user.click(screen.getByRole('button', { name: 'Move third into visible slot' }));

    expect(screen.getByTestId('pane-tabs').textContent).toBe(
      `pane-left:${PINNED_TAB_ID},${THIRD_TAB_ID},${OTHER_TAB_ID}`,
    );
    expect(screen.getByTestId('pane-visible-tabs').textContent).toBe(
      `pane-left:${PINNED_TAB_ID},new-tab:1,${THIRD_TAB_ID},${OTHER_TAB_ID}`,
    );
  });

  test('reopens a background pane tab in its surviving owner pane', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close other in left' }));
    expect(screen.getByTestId('pane-tabs').textContent).not.toContain(OTHER_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Reopen pane tab' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-left');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent).toContain(
      `pane-left:${PINNED_TAB_ID},${OTHER_TAB_ID}`,
    );
  });
});

const RENAME_FOO = docTabId('foo.md');
const RENAME_BAR = docTabId('bar.md');
const RENAME_BAZZ = docTabId('bazz.md');

function seedRenameSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [RENAME_FOO, RENAME_BAR],
        [],
        RENAME_FOO,
        new Date('2026-05-16T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function RenameHarness({ fromPath, toPath }: RenamedDocMapping) {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <button
        type="button"
        onClick={() => void ctx.reconcileLocalRename({ renamed: [{ fromPath, toPath }] })}
      >
        Rename
      </button>
    </>
  );
}

function AuthRenameHarness() {
  const ctx = useDocumentContext();
  return (
    <button
      type="button"
      onClick={() =>
        ctx.openTarget(
          { kind: 'doc', target: 'from.md', documentPath: 'from.md' },
          { disposition: 'permanent', consumeActiveNewTab: true },
        )
      }
    >
      Select source
    </button>
  );
}

describe('DocumentContext local rename reconciliation — preserves tab position', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('renaming an open tab keeps its index in both openTabs and visibleTabIds', async () => {
    seedRenameSession();
    render(<RenameHarness fromPath="foo.md" toPath="bazz.md" />, {
      wrapper: ProviderHarness,
    });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${RENAME_FOO}|${RENAME_BAR}`);
    expect(screen.getByTestId('visible-tabs').textContent).toBe(`${RENAME_FOO}|${RENAME_BAR}`);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${RENAME_BAZZ}|${RENAME_BAR}`);
    expect(screen.getByTestId('visible-tabs').textContent).toBe(`${RENAME_BAZZ}|${RENAME_BAR}`);
  });

  test('renaming the active tab commits the remapped tab id to activeTabId', async () => {
    seedRenameSession();
    render(<RenameHarness fromPath="foo.md" toPath="bazz.md" />, {
      wrapper: ProviderHarness,
    });

    expect(screen.getByTestId('active-tab').textContent).toBe(RENAME_FOO);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    expect(screen.getByTestId('active-tab').textContent).toBe(RENAME_BAZZ);
  });

  test('renaming a non-active tab leaves activeTabId untouched', async () => {
    seedRenameSession();
    render(<RenameHarness fromPath="bar.md" toPath="bazz.md" />, {
      wrapper: ProviderHarness,
    });

    expect(screen.getByTestId('active-tab').textContent).toBe(RENAME_FOO);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    expect(screen.getByTestId('active-tab').textContent).toBe(RENAME_FOO);
    expect(screen.getByTestId('open-tabs').textContent).toBe(`${RENAME_FOO}|${RENAME_BAZZ}`);
  });

  test('auth rename navigates when the current target matches even if another pool doc is active', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    render(<AuthRenameHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Select source' }));

    const pool = (
      window as unknown as {
        __providerPool?: {
          open(documentPath: string): void;
          setActive(documentPath: string): void;
          onRenameRedirect?: (input: {
            fromDocumentPath: string;
            toDocumentPath: string;
            hadOpenProvider: boolean;
            hadSynced: boolean;
          }) => void;
        };
      }
    ).__providerPool;
    expect(pool).toBeDefined();
    pool?.open('other.md');
    pool?.setActive('other.md');

    act(() => {
      pool?.onRenameRedirect?.({
        fromDocumentPath: 'from.md',
        toDocumentPath: 'to.md',
        hadOpenProvider: true,
        hadSynced: true,
      });
    });
    listDocuments(['to.md', 'other.md']);

    await waitFor(() => {
      expect(window.location.hash).toBe('#/to.md');
    });
  });
});

test('Guest reconnects revalidate after disconnects and authorization changes', async () => {
  let context: ReturnType<typeof useDocumentContext> | undefined;
  function GuestHarness() {
    const value = useDocumentContext();
    useLayoutEffect(() => {
      context = value;
    }, [value]);
    return null;
  }
  const onDisconnected = vi.fn();
  const onRejected = vi.fn();
  render(
    <DocumentProvider
      readOnlyDocument={{
        documentPath: 'shared',
        docExt: '.md',
        collaborationUrl: 'ws://localhost:1/collab',
        principal: {
          id: 'guest',
          displayName: 'Guest',
          displayEmail: '',
          display_name: 'Guest',
          display_email: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          source: 'authenticated',
        },
        onDisconnected,
        onRejected,
        onRenameRedirect: vi.fn(),
      }}
    >
      <GuestHarness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(context?.providerPool).toBeTruthy());
  const session = context?.collaborationSession;
  const entry = context?.providerPool?.open('shared');
  if (!session || !entry) throw new Error('Guest provider missing');
  const dispatchClose = (code: number, reason?: string) => {
    const emit: unknown = Reflect.get(session.websocket, 'emit');
    if (typeof emit !== 'function') throw new Error('The WebSocket event source is missing');
    act(() => {
      Reflect.apply(emit, session.websocket, ['close', { event: { code, reason } }]);
    });
  };
  dispatchClose(1008, 'Reconnect to refresh authentication');
  expect(onRejected).not.toHaveBeenCalled();
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1000);
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1008, 'Project authorization changed');
  expect(onRejected).not.toHaveBeenCalled();
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1008, 'Unknown policy close');
  expect(onRejected).toHaveBeenCalledWith('policy-close');
  dispatchClose(1000);
  expect(onDisconnected).toHaveBeenCalledOnce();
});
