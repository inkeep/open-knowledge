import { cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PropertyContext', () => ({
  PropertyProvider: ({ children }: { children: ReactNode }) => children,
  useProperties: () => ({ requestAddProperty: () => {} }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    focusedPaneId: 'pane-test',
    activeDocName: null,
    activeProvider: null,
    activeTarget: null,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
  useOptionalDocumentContext: () => null,
  useDocumentTransition: () => ({ openDocumentTransition: null }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('./EditorWorkspace', () => ({
  EditorWorkspace: ({
    renderHeader,
    renderPane,
  }: {
    renderHeader: (tabs: ReactNode) => ReactNode;
    renderPane: (context: {
      pane: { id: string };
      isFocused: boolean;
      activityDocName: string | null;
    }) => ReactNode;
  }) => (
    <>
      {renderHeader(<div data-testid="workspace-tabs" />)}
      {renderPane({ pane: { id: 'pane-test' }, isFocused: true, activityDocName: null })}
    </>
  ),
}));
vi.mock('@/hooks/use-document-stats', () => ({ useDocumentStats: () => null }));
vi.mock('@/hooks/use-conflicts', () => ({
  useDocConflict: () => null,
  useConflicts: () => ({ conflicts: [], loading: false, error: null, refresh: () => {} }),
}));
vi.mock('@/presence/use-sync-status', () => ({ useSyncStatus: () => 'synced' }));
vi.mock('@/components/BottomComposer', () => ({ BottomComposer: () => null }));
vi.mock('@/components/EditorFooter', () => ({ EditorFooter: () => null }));
vi.mock('@/components/EmptyEditorState', () => ({ EmptyEditorState: () => null }));

const { EditorArea } = await import('./EditorArea');
const { FileSidebarProvider } = await import('@/components/FileSidebarProvider');
const { TooltipProvider } = await import('@/components/ui/tooltip');

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('EditorArea editor card rows', () => {
  test('a note window keeps the tab row target above the row and renders the flat card', () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        windowKind: 'note',
        config: {},
        editor: { notifyViewMenuStateChanged: () => {} },
      },
    });
    renderWithI18n(
      <FileSidebarProvider>
        <TooltipProvider>
          <EditorArea
            editorMode="wysiwyg"
            onModeChange={() => {}}
            activeTab="timeline"
            onActiveTabChange={() => {}}
            terminalBridge={{} as never}
            dockTree={DEFAULT_DOCK_TREE}
            onDockTreeChange={() => {}}
          />
        </TooltipProvider>
      </FileSidebarProvider>,
    );
    const panels = document.querySelector('[data-editor-area-panels]');
    const header = document.querySelector('[data-editor-area-header]');
    const card = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
    const innerRow = document.querySelector('[data-editor-row="inner"]');
    expect(innerRow).not.toBeNull();
    expect(header?.nextElementSibling).toBe(panels);
    expect(panels?.contains(header)).toBe(false);
    expect(card?.getAttribute('data-variant')).toBe('flat');
    expect(innerRow?.contains(card)).toBe(false);
    expect(card?.contains(innerRow)).toBe(true);
  });
});
