import type { EmbeddedHost } from '@inkeep/openknowledge-core/constants/embedded-host';
import { cleanup, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import type { DocumentListing } from '@/lib/documents-fetch';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const host = vi.hoisted(() => ({ embedded: null as EmbeddedHost }));
vi.mock('@inkeep/openknowledge-core/constants/embedded-host', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@inkeep/openknowledge-core/constants/embedded-host')>();
  return { ...actual, detectEmbeddedHostFromBrowser: () => host.embedded };
});

const fetchDocumentListShared = vi.fn<() => Promise<DocumentListing>>();
vi.doMock('@/lib/documents-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-fetch')>();
  return { ...actual, fetchDocumentListShared };
});

const noDocumentOpen = {
  activeDocName: null,
  activeProvider: null,
  activeTarget: null,
  activeNewTabId: null,
  recycleDocument: () => {},
};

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
    useDocumentContext: () => noDocumentOpen,
    useOptionalDocumentContext: () => null,
    useDocumentTransition: () => ({ openDocumentTransition: null }),
    isBlobRunnerNewTabId: () => false,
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
  return { ...actual, useSyncStatus: () => 'synced' };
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
        activityDocName: string | null;
      }) => ReactNode;
    }) =>
      renderPane({
        pane: { id: 'pane-test' },
        isFocused: true,
        activityDocName: null,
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
  return { ...actual, EditorActivityPool: () => <div data-testid="editor-pool" /> };
});
vi.doMock('@/editor/find-replace/FindReplaceController', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/editor/find-replace/FindReplaceController')>();
  return { ...actual, FindReplaceController: () => null };
});
vi.doMock('./EditorToolbar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorToolbar')>();
  return { ...actual, EditorToolbar: () => <div data-testid="editor-toolbar" /> };
});
vi.doMock('./EditorFooter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorFooter')>();
  return { ...actual, EditorFooter: () => <div data-testid="editor-footer" /> };
});
vi.doMock('./editor-area-overlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./editor-area-overlay')>();
  return { ...actual, shouldPaintOverlay: () => false };
});
vi.doMock('@/components/DocPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DocPanel')>();
  return { ...actual, DocPanel: () => <div data-testid="doc-panel" /> };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: () => Promise.resolve({ ok: true }) }),
  };
});

const { EditorArea } = await import('./EditorArea');
const { PageListProvider } = await import('./PageListContext');

function oneDocumentListing(): DocumentListing {
  return {
    entries: [
      {
        kind: 'document' as const,
        docName: 'welcome',
        docExt: '.md',
        path: 'welcome.md',
        size: 12,
        modified: '2026-01-01T00:00:00.000Z',
        isSymlink: false,
        targetPath: null,
      },
    ],
    request: 1,
    listed: null,
  };
}

function renderEmptyEditorArea(panes: Pick<ComponentProps<typeof EditorArea>, 'agentsVisible'>) {
  renderWithI18n(
    <TooltipProvider>
      <PageListProvider>
        <FileSidebarProvider>
          <EditorArea
            editorMode="wysiwyg"
            onModeChange={() => {}}
            activeTab="timeline"
            onActiveTabChange={() => {}}
            dockTree={DEFAULT_DOCK_TREE}
            onDockTreeChange={() => {}}
            {...panes}
          />
        </FileSidebarProvider>
      </PageListProvider>
    </TooltipProvider>,
  );
}

const copyablePromptRows = () => screen.queryAllByTestId(/^copy-prompt-/);

describe('EditorArea with no document open', () => {
  beforeEach(() => {
    setAdvertisedServerCapabilities({ agentThreads: true });
    fetchDocumentListShared.mockResolvedValue(oneDocumentListing());
  });
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
    host.embedded = null;
  });

  test('in an embedded host with the Agents panel open offers a new file and no prompts', async () => {
    host.embedded = 'cursor';
    renderEmptyEditorArea({ agentsVisible: true });

    expect(await screen.findByRole('button', { name: 'Create a new file' })).toBeTruthy();
    expect(copyablePromptRows()).toEqual([]);
    expect(screen.queryByTestId('create-prompt-card')).toBeNull();
  });

  test('in an embedded host with the Agents panel closed shows the copyable prompts', async () => {
    host.embedded = 'cursor';
    renderEmptyEditorArea({ agentsVisible: false });

    await vi.waitFor(() => expect(copyablePromptRows().length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: /or create a new file/ })).toBeTruthy();
    expect(screen.queryByTestId('create-prompt-card')).toBeNull();
  });

  test('outside an embedded host with the Agents panel open shows the prompt composer', async () => {
    renderEmptyEditorArea({ agentsVisible: true });

    expect(await screen.findByTestId('create-prompt-card')).toBeTruthy();
    expect(screen.getByTestId('create-view')).toBeTruthy();
    expect(copyablePromptRows()).toEqual([]);
  });
});
