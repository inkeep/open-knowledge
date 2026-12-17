import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ASK_COMPOSER_HEIGHT_VAR, publishedAskComposerHeightPx } from '@/editor/ask-composer-inset';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const sourceDocument = new Y.Doc();
afterAll(() => sourceDocument.destroy());

function docCtxFor(documentPath: string, folder = false) {
  return {
    activePath: documentPath,
    activeProvider: {
      configuration: { name: documentPath },
      document: sourceDocument,
      on: () => {},
      off: () => {},
    },
    activeTarget: folder
      ? { kind: 'folder' as const, folderPath: documentPath }
      : { kind: 'doc' as const, target: documentPath, documentPath },
    activeNewTabId: null,
    recycleDocument: () => {},
  };
}

let docCtx: ReturnType<typeof docCtxFor> = docCtxFor('notes');

vi.doMock('./FolderOverview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FolderOverview')>();
  return {
    ...actual,
    FolderOverview: () => <div data-testid="folder-overview" />,
  };
});

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/perf')>();
  return {
    ...actual,
    mark: () => {},
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});
vi.doMock('@/components/PropertyContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PropertyContext')>();
  return {
    ...actual,
    PropertyProvider: ({ children }: { children: ReactNode }) => children,
    useProperties: () => ({ requestAddProperty: () => {} }),
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => docCtx,
    useOptionalDocumentContext: () => null,
    useDocumentTransition: () => ({ openDocumentTransition: null }),
    isBlobRunnerNewTabId: () => false,
  };
});
vi.doMock('@/hooks/use-document-stats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-document-stats')>();
  return {
    ...actual,
    useDocumentStats: () => null,
  };
});
vi.doMock('@/hooks/use-selection-stats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-stats')>();
  return {
    ...actual,
    useSelectionStats: () => null,
  };
});
vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useDocConflict: () => null,
    useConflicts: () => ({ conflicts: [], loading: false, error: null, refresh: () => {} }),
  };
});
vi.doMock('@/presence/use-sync-status', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/presence/use-sync-status')>();
  return {
    ...actual,
    useSyncStatus: () => 'synced',
  };
});
vi.doMock('@/components/EditorSkeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/EditorSkeleton')>();
  return {
    ...actual,
    EditorSkeleton: () => <div data-testid="editor-skeleton" />,
  };
});
vi.doMock('@/components/EmptyEditorState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/EmptyEditorState')>();
  return {
    ...actual,
    EmptyEditorState: () => <div data-testid="empty-editor-state" />,
  };
});
vi.doMock('./EditorWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorWorkspace')>();
  return {
    ...actual,
    EditorWorkspace: ({
      renderPane,
    }: {
      renderPane: (context: {
        pane: { id: string };
        isFocused: boolean;
        activityPath: string | null;
      }) => ReactNode;
    }) =>
      renderPane({
        pane: { id: 'pane-test' },
        isFocused: true,
        activityPath: null,
      }),
  };
});
vi.doMock('react-resizable-panels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-resizable-panels')>();
  return {
    ...actual,
    usePanelRef: () => ({ current: { collapse: () => {}, expand: () => {} } }),
    useGroupRef: () => ({ current: { getLayout: () => [], setLayout: () => {} } }),
  };
});
vi.doMock('@/components/ui/resizable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/resizable')>();
  return {
    ...actual,
    ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    ResizableHandle: () => <div />,
  };
});
vi.doMock('./EditorActivityPool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorActivityPool')>();
  return {
    ...actual,
    EditorActivityPool: () => <div data-testid="editor-pool" />,
  };
});
vi.doMock('@/editor/find-replace/FindReplaceController', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/editor/find-replace/FindReplaceController')>();
  return {
    ...actual,
    FindReplaceController: () => null,
  };
});
vi.doMock('./EditorToolbar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorToolbar')>();
  return {
    ...actual,
    EditorToolbar: () => <div data-testid="editor-toolbar" />,
  };
});
vi.doMock('./EditorFooter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorFooter')>();
  return {
    ...actual,
    EditorFooter: () => <div data-testid="editor-footer" />,
  };
});
vi.doMock('./editor-area-overlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./editor-area-overlay')>();
  return {
    ...actual,
    shouldPaintOverlay: () => false,
  };
});
vi.doMock('@/components/DocPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DocPanel')>();
  return {
    ...actual,
    DocPanel: () => <div data-testid="doc-panel" />,
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble(),
  };
});
vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
  };
});
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {}, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: () => Promise.resolve({ ok: true }) }),
  };
});

const { EditorArea } = await import('./EditorArea');

function markPageAsCloudWeb(): void {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(meta);
  onTestFinished(() => meta.remove());
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_BRAIN = {
  brain: {
    host: 'cloud',
    account: {
      server: issued(parseCloudServer('https://app.openknowledge.com')),
      accountId: 'usr_1',
    },
    workspaceId: 'wsp_9z8y',
    brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
  },
  name: 'Handbook',
} as const;

type Panes = {
  editorVisible?: boolean;
  agentsVisible?: boolean;
  agentsFocusRevealNonce?: number;
  parked?: boolean;
};

function focusElsewhere(): HTMLElement {
  const button = document.createElement('button');
  document.body.append(button);
  onTestFinished(() => button.remove());
  button.focus();
  return button;
}

function editorArea({ parked = false, ...panes }: Panes) {
  return (
    <TooltipProvider>
      <FileSidebarProvider>
        <Activity mode={parked ? 'hidden' : 'visible'}>
          <EditorArea
            editorMode="wysiwyg"
            onModeChange={() => {}}
            activeTab="timeline"
            onActiveTabChange={() => {}}
            dockTree={DEFAULT_DOCK_TREE}
            onDockTreeChange={() => {}}
            {...panes}
          />
        </Activity>
      </FileSidebarProvider>
    </TooltipProvider>
  );
}

function renderEditorArea(panes: Panes = {}) {
  const view = renderWithI18n(editorArea(panes));
  return { setPanes: (next: Panes) => view.rerender(editorArea(next)) };
}

function insetScrollport(): HTMLElement {
  const scroller = document.createElement('div');
  scroller.className = 'editor-doc-scroll';
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  return scroller;
}

function watchInsetWithdrawals() {
  const withdrawn: string[] = [];
  function collect(records: MutationRecord[]) {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node instanceof HTMLStyleElement && node.textContent?.includes(ASK_COMPOSER_HEIGHT_VAR))
          withdrawn.push(node.textContent);
      }
    }
  }
  const observer = new MutationObserver(collect);
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    collect(observer.takeRecords());
    return withdrawn.length;
  };
}

const composerInput = () => page.getByRole('textbox', { name: 'Ask AI' });

describe('the real Ask composer across an Agents panel toggle', () => {
  beforeEach(() => {
    setAdvertisedServerCapabilities({ agentThreads: true });
  });
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
  });

  test('the document composer keeps its draft and its page inset while the Agents panel opens and closes', async () => {
    docCtx = docCtxFor('notes');
    const scroller = insetScrollport();
    const { setPanes } = renderEditorArea({ agentsVisible: false });
    await expect.element(composerInput()).toBeVisible();
    await userEvent.fill(composerInput(), 'draft kept across the toggle');
    await expect.element(composerInput()).toHaveTextContent('draft kept across the toggle');
    const input = composerInput().element();
    const published = publishedAskComposerHeightPx();
    expect(published).toBeGreaterThan(0);
    expect(getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR)).toBe(
      `${published}px`,
    );
    const withdrawals = watchInsetWithdrawals();

    for (const agentsVisible of [true, false, true]) {
      setPanes({ agentsVisible });
      expect(composerInput().element(), `Agents panel open: ${agentsVisible}`).toBe(input);
      expect(input.textContent).toContain('draft kept across the toggle');
      expect(getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR)).toBe(
        `${published}px`,
      );
    }
    expect(
      withdrawals(),
      'toggling the Agents panel must never withdraw the inset the page reserves for the composer',
    ).toBe(0);

    setPanes({ agentsVisible: true, parked: true });
    expect(
      withdrawals(),
      'positive control: parking the editor area withdraws the inset, so the zero above was ' +
        'observed by a watcher that sees a withdrawal',
    ).toBe(1);
    expect(getComputedStyle(scroller).getPropertyValue(ASK_COMPOSER_HEIGHT_VAR)).toBe('0px');
  });

  test('the folder composer keeps its draft while the Agents panel opens and closes', async () => {
    docCtx = docCtxFor('specs', true);
    const { setPanes } = renderEditorArea({ agentsVisible: false });
    await expect.element(composerInput()).toBeVisible();
    await userEvent.fill(composerInput(), 'folder draft kept');
    await expect.element(composerInput()).toHaveTextContent('folder draft kept');
    const input = composerInput().element();

    for (const agentsVisible of [true, false]) {
      setPanes({ agentsVisible });
      expect(composerInput().element(), `Agents panel open: ${agentsVisible}`).toBe(input);
      expect(input.textContent).toContain('folder draft kept');
    }
  });
});

describe('the Agents panel of a Cloud brain', () => {
  beforeEach(() => {
    docCtx = docCtxFor('notes');
    markPageAsCloudWeb();
    installShellClients();
    enterBrain(CLOUD_BRAIN);
  });
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
    switchBrainScope({ brainPath: null });
  });

  const setupHeading = () => page.getByRole('heading', { name: 'Use agents with OpenKnowledge' });

  test('in a browser shows how to use agents, and no composer, while the panel is open', async () => {
    const { setPanes } = renderEditorArea({ agentsVisible: true });
    await expect.element(setupHeading()).toBeVisible();
    await expect.element(composerInput()).not.toBeInTheDocument();

    setPanes({ agentsVisible: false });
    await expect.element(setupHeading()).not.toBeInTheDocument();
  });

  test('moves focus to the panel when someone asks to open it, once per request', async () => {
    const { setPanes } = renderEditorArea({ agentsVisible: false, agentsFocusRevealNonce: 0 });

    focusElsewhere();
    setPanes({ agentsVisible: true, agentsFocusRevealNonce: 1 });
    await expect.element(setupHeading()).toHaveFocus();

    const elsewhere = focusElsewhere();
    setPanes({ agentsVisible: true, agentsFocusRevealNonce: 1, parked: true });
    setPanes({ agentsVisible: true, agentsFocusRevealNonce: 1 });
    await expect.element(setupHeading()).toBeVisible();
    expect(document.activeElement).toBe(elsewhere);
  });

  test('takes focus as it reappears only when nothing else has it', async () => {
    const { setPanes } = renderEditorArea({ agentsVisible: false });
    const elsewhere = focusElsewhere();
    setPanes({ agentsVisible: true });
    await expect.element(setupHeading()).toBeVisible();
    expect(document.activeElement).toBe(elsewhere);

    page.getByRole('link', { name: 'Setup steps' }).element().focus();
    setPanes({ agentsVisible: false });
    await expect.element(setupHeading()).not.toBeInTheDocument();
    setPanes({ agentsVisible: true });
    await expect.element(setupHeading()).toHaveFocus();
  });

  test('lays out the panel alone and then the document alone as each is selected', async () => {
    const documentUsable = () =>
      document.querySelector('[data-editor-workspace-column]')?.closest('[inert]') === null;
    const { setPanes } = renderEditorArea({ editorVisible: false, agentsVisible: true });
    await expect.element(setupHeading()).toBeVisible();
    expect(documentUsable()).toBe(false);

    setPanes({ editorVisible: true, agentsVisible: false });
    await expect.poll(documentUsable).toBe(true);
    await expect.element(setupHeading()).not.toBeInTheDocument();
  });

  test('leaves the panel to the chats where the server hosts them', async () => {
    setAdvertisedServerCapabilities({ agentThreads: true });
    renderEditorArea({ agentsVisible: true });
    await expect.element(composerInput()).toBeVisible();
    await expect.element(setupHeading()).not.toBeInTheDocument();
  });
});
