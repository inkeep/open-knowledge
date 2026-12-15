import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { pendingReceiveNavStore } from '@/lib/share/pending-receive-nav-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { EditorWorkspaceActivityBindings } from './EditorWorkspace';

const MISSING_DOC_CTX = {
  activeDocName: 'notes/plan.md',
  activeProvider: {} as never,
  activeTarget: { kind: 'missing', target: 'notes/plan.md' },
  recycleDocument: () => {},
};
let docCtx: typeof MISSING_DOC_CTX = MISSING_DOC_CTX;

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
      renderActivityPool,
      renderPane,
    }: {
      renderActivityPool?: (bindings: EditorWorkspaceActivityBindings) => ReactNode;
      renderPane: (context: {
        pane: { id: string };
        isFocused: boolean;
        activityDocName: string | null;
        activityMount: ReactNode;
      }) => ReactNode;
    }) => (
      <>
        {renderPane({
          pane: { id: 'pane-test' },
          isFocused: true,
          activityDocName: docCtx.activeDocName,
          activityMount: <div data-testid="activity-mount" />,
        })}
        {renderActivityPool?.({
          activityHosts: new Map(),
          parkingHost: document.body,
          visibleDocNames: new Set([docCtx.activeDocName]),
          actionHosts: new Map(),
        })}
      </>
    ),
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
vi.doMock('@/components/ShareReceiveMissPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ShareReceiveMissPanel')>();
  return {
    ...actual,
    ShareReceiveMissPanel: ({ nav }: { nav: { path: string } }) => (
      <div data-testid="miss-panel" data-path={nav.path} />
    ),
  };
});
vi.doMock('./EditorActivityPool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorActivityPool')>();
  return {
    ...actual,
    EditorActivityPool: ({ editorPlaceholder }: { editorPlaceholder?: string }) => (
      <div data-testid="editor-pool" data-placeholder={editorPlaceholder} />
    ),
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
vi.doMock('./BottomComposer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./BottomComposer')>();
  return {
    ...actual,
    BottomComposer: () => <div data-testid="bottom-composer" />,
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

const { EditorArea } = await import('./EditorArea');

function renderEditorArea() {
  return renderWithI18n(
    <FileSidebarProvider>
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        dockTree={DEFAULT_DOCK_TREE}
        onDockTreeChange={() => {}}
      />
    </FileSidebarProvider>,
  );
}

describe('EditorArea share-receive miss guard', () => {
  beforeEach(() => {
    cleanup();
    docCtx = MISSING_DOC_CTX;
    pendingReceiveNavStore.clear();
    window.location.hash = '';
  });
  afterEach(() => {
    cleanup();
    pendingReceiveNavStore.clear();
  });

  test('renders the miss panel for a share-receive miss instead of create-mode', () => {
    pendingReceiveNavStore.arm({ kind: 'doc', path: storedDocumentPath('notes/plan.md') });
    renderEditorArea();

    expect(screen.getByTestId('miss-panel').getAttribute('data-path')).toBe('notes/plan.md');
    expect(screen.queryByTestId('editor-pool')).toBeNull();
  });

  test('leaves create-mode reachable for an unarmed missing target (wiki-link)', () => {
    renderEditorArea();

    expect(screen.queryByTestId('miss-panel')).toBeNull();
    const pool = screen.getByTestId('editor-pool');
    expect(pool.getAttribute('data-placeholder')).toBe('Start writing to create this page');
  });

  test('does not divert a missing target whose path differs from the armed nav', () => {
    pendingReceiveNavStore.arm({ kind: 'doc', path: storedDocumentPath('notes/plan.md.md') });
    renderEditorArea();

    expect(screen.queryByTestId('miss-panel')).toBeNull();
    expect(screen.getByTestId('editor-pool')).toBeTruthy();
  });
});
