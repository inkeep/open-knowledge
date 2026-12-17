import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

type EditorMode = 'wysiwyg' | 'source';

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

let docCtx: ReturnType<typeof docCtxFor> = docCtxFor('notes/example.ts');
let selectionStatsSurfaces: string[] = [];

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
    useSelectionStats: (_activePath: string | null, surface: string) => {
      selectionStatsSurfaces.push(surface);
      return null;
    },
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
vi.doMock('./BottomComposer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./BottomComposer')>();
  return {
    ...actual,
    BottomComposer: ({ surface }: { surface?: string }) => (
      <div data-testid="bottom-composer" data-surface={surface ?? ''} />
    ),
  };
});

const { EditorArea } = await import('./EditorArea');

type PaneProps = Pick<ComponentProps<typeof EditorArea>, 'agentsVisible' | 'editorVisible'>;

function editorAreaElement(editorMode: EditorMode, panes: PaneProps = {}) {
  return (
    <FileSidebarProvider>
      <EditorArea
        editorMode={editorMode}
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        dockTree={DEFAULT_DOCK_TREE}
        onDockTreeChange={() => {}}
        {...panes}
      />
    </FileSidebarProvider>
  );
}

function renderEditorArea(editorMode: EditorMode, panes: PaneProps = {}) {
  const view = renderWithI18n(editorAreaElement(editorMode, panes));
  return {
    rerenderPanes: (next: PaneProps) => view.rerender(editorAreaElement(editorMode, next)),
  };
}

function composerSurfaceFor(documentPath: string, editorMode: EditorMode): string {
  cleanup();
  docCtx = docCtxFor(documentPath);
  renderEditorArea(editorMode);
  return screen.getByTestId('bottom-composer').getAttribute('data-surface') ?? '';
}

function footerSelectionSurfaceFor(documentPath: string, editorMode: EditorMode): string {
  cleanup();
  docCtx = docCtxFor(documentPath);
  selectionStatsSurfaces = [];
  renderEditorArea(editorMode);
  const surface = selectionStatsSurfaces.at(-1);
  if (surface === undefined) throw new Error('EditorArea never asked for selection stats');
  return surface;
}

describe('EditorArea derives an editing surface from the document, not the markdown mode toggle', () => {
  beforeEach(() => {
    setAdvertisedServerCapabilities({ agentThreads: true });
  });
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
    vi.unstubAllGlobals();
  });

  test.each([
    { server: true, desktop: false, visible: true },
    { server: false, desktop: true, visible: true },
    { server: true, desktop: true, visible: true },
    { server: false, desktop: false, visible: false },
  ])('the composer follows agent chat availability: %j', ({ server, desktop, visible }) => {
    setAdvertisedServerCapabilities({ agentThreads: server });
    if (desktop) {
      setBrainRuntime(true);
      vi.stubGlobal('okDesktop', {
        windowKind: 'main',
        config: { mcpLauncher: 'cloud' },
        agents: {},
      });
    }
    for (const folder of [false, true]) {
      cleanup();
      docCtx = docCtxFor('notes', folder);
      renderEditorArea('wysiwyg');
      expect(screen.queryByTestId('bottom-composer') !== null).toBe(visible);
    }
  });

  test.each([
    { shown: 'a file opened on its own', windowKind: 'lone-file', visible: false },
    { shown: 'a folder', windowKind: 'main', visible: true },
  ] as const)(
    'on the desktop, before its server answers, $shown offers the composer: $visible',
    async ({ windowKind, visible }) => {
      __resetServerCapabilitiesStoreForTests();
      setBrainRuntime(true);
      vi.stubGlobal('okDesktop', { windowKind, config: { mcpLauncher: 'standard' }, agents: {} });
      if (windowKind === 'lone-file') {
        enterLoneFile(
          {
            origin: 'http://127.0.0.1:4311',
            documentName: 'notes',
            fileName: 'notes.md',
            path: '/Users/me/notes.md',
          },
          await loneFileDigest('/Users/me/notes.md'),
        );
      } else {
        enterBrain({
          brain: {
            host: 'device',
            brainId:
              parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
              expect.unreachable('the brain id parses'),
          },
          server: 'http://127.0.0.1:4310',
        });
      }
      cleanup();
      docCtx = docCtxFor('notes');
      renderEditorArea('wysiwyg');
      expect(screen.queryByTestId('bottom-composer') !== null).toBe(visible);
    },
  );

  test('a markdown document takes its composer surface from the mode toggle', () => {
    expect(composerSurfaceFor('notes/example', 'wysiwyg')).toBe('wysiwyg');
    expect(composerSurfaceFor('notes/example', 'source')).toBe('source');
  });

  test('a markdown document takes its selection-stats surface from the mode toggle', () => {
    expect(footerSelectionSurfaceFor('notes/example', 'wysiwyg')).toBe('wysiwyg');
    expect(footerSelectionSurfaceFor('notes/example', 'source')).toBe('source');
  });

  test('an editable text doc gets one composer surface whichever way the toggle is left', () => {
    const underWysiwyg = composerSurfaceFor('notes/example.ts', 'wysiwyg');
    const underSource = composerSurfaceFor('notes/example.ts', 'source');

    const message =
      'a .ts file is edited in CodeMirror whatever the markdown mode toggle says, so the surface ' +
      'handed to the composer has to be the CodeMirror one under either toggle position. Got ' +
      `"${underWysiwyg}" under wysiwyg and "${underSource}" under source`;
    expect(underWysiwyg, message).toBe('source');
    expect(underSource, message).toBe('source');
  });

  test('an editable text doc gets one selection-stats surface whichever way the toggle is left', () => {
    const underWysiwyg = footerSelectionSurfaceFor('notes/example.ts', 'wysiwyg');
    const underSource = footerSelectionSurfaceFor('notes/example.ts', 'source');

    const message =
      'the footer reads selection stats under a surface key, and for a .ts file that key has to ' +
      'be the CodeMirror one under either toggle position. Got ' +
      `"${underWysiwyg}" under wysiwyg and "${underSource}" under source`;
    expect(underWysiwyg, message).toBe('source');
    expect(underSource, message).toBe('source');
  });
});

describe('EditorArea keeps the Ask composer beside the Agents panel', () => {
  beforeEach(() => {
    setAdvertisedServerCapabilities({ agentThreads: true });
  });
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
  });

  test.each([
    { shown: 'a document', folder: false },
    { shown: 'a folder', folder: true },
  ])('$shown shows its composer with the Agents panel already open', ({ folder }) => {
    docCtx = docCtxFor('notes', folder);
    renderEditorArea('wysiwyg', { agentsVisible: true });
    expect(screen.queryByTestId('bottom-composer')).not.toBeNull();
  });

  test('switching from the editor to Agents and back keeps the composer mounted', () => {
    docCtx = docCtxFor('notes');
    const { rerenderPanes } = renderEditorArea('wysiwyg');
    const composer = screen.getByTestId('bottom-composer');

    rerenderPanes({ agentsVisible: true, editorVisible: false });
    expect(screen.getByTestId('bottom-composer')).toBe(composer);
    rerenderPanes({ agentsVisible: false });
    expect(screen.getByTestId('bottom-composer')).toBe(composer);
  });
});
