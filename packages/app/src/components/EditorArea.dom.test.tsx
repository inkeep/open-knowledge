import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { DEFAULT_DOCK_TREE, type DockNode, moveDockPane } from '@/lib/dock-tree';
import type { PaneId } from '@/lib/pane-visibility-store';
import { SIDEBAR_PINS_KEY } from '@/lib/sidebar-pin-store';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
} from '@/test-utils/asset-versions-fetch.test-helper';
import type { PanelTab } from './DocPanel';
import type { SessionPlacements } from './EditorArea';
import { FileListHostProvider } from './FileListHost';
import type { ResolvedNavigationTarget, SkillFileNavigationTarget } from './navigation-targets';

const panelOnResizeById = new Map<
  string,
  ((size: { asPercentage: number; inPixels: number }) => void) | null
>();

vi.doMock('@/lib/perf', () => ({
  mark: () => {},
  ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
}));

vi.doMock('@/components/PropertyContext', () => ({
  PropertyProvider: ({ children }: { children: ReactNode }) => children,
  useProperties: () => ({ requestAddProperty: () => {} }),
}));

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ projectBinding: null }),
}));

let skillFileText = '# Stored\n';
vi.doMock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  loadSkillFileText: async () => ({ ok: true, text: skillFileText }),
}));

const FOLDER_DOC_CTX = {
  activePath: 'folder/index',
  activeProvider: null,
  activeTarget: { kind: 'folder', target: 'folder', folderPath: 'folder' },
  recycleDocument: () => {},
};
const openTarget = vi.fn<(target: ResolvedNavigationTarget) => void>();
const EMPTY_DOC_CTX = {
  focusedPaneId: 'pane-test',
  activePath: null,
  activeProvider: null,
  activeTarget: null,
  recycleDocument: () => {},
  openTarget,
};
const LARGE_FILE_DOC_CTX = {
  activePath: 'big',
  activeProvider: null,
  activeTarget: { kind: 'large-file', documentPath: 'big', size: 9_999_999, limit: 1_000_000 },
  recycleDocument: () => {},
};
const ASSET_DOC_CTX = {
  activePath: null,
  activeProvider: null,
  activeTarget: { kind: 'asset', assetPath: 'images/diagram.png', mediaKind: 'image' },
  recycleDocument: () => {},
};
const FOLDER_LIVE_CTX = {
  ...FOLDER_DOC_CTX,
  activeProvider: {
    configuration: { name: 'docs/notes' },
    document: new Y.Doc(),
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider,
};
const DOC_LIVE_CTX = {
  ...FOLDER_LIVE_CTX,
  activePath: 'docs/notes',
  activeTarget: { kind: 'doc', target: 'docs/notes', documentPath: 'docs/notes' },
};
const DOC_COLD_CTX = {
  activePath: null,
  activeProvider: null,
  activeTarget: { kind: 'doc', target: 'some-doc', documentPath: 'some-doc' },
  recycleDocument: () => {},
};
const SKILL_FILE_TARGET: SkillFileNavigationTarget = {
  kind: 'skill-file',
  target: 'global/demo:codex/references/notes.md',
  scope: 'global',
  name: 'demo',
  host: 'codex',
  path: 'references/notes.md',
};
const SKILL_FILE_DOC_CTX = {
  ...EMPTY_DOC_CTX,
  activeTarget: SKILL_FILE_TARGET,
};
let docCtx:
  | typeof FOLDER_DOC_CTX
  | typeof FOLDER_LIVE_CTX
  | typeof DOC_LIVE_CTX
  | (Omit<typeof DOC_LIVE_CTX, 'activeProvider'> & { activeProvider: null })
  | typeof EMPTY_DOC_CTX
  | typeof LARGE_FILE_DOC_CTX
  | typeof ASSET_DOC_CTX
  | typeof DOC_COLD_CTX
  | typeof SKILL_FILE_DOC_CTX = FOLDER_DOC_CTX;
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => docCtx,
  useOptionalDocumentContext: () => null,
  useDocumentTransition: () => ({ openDocumentTransition: null }),
  isBlobRunnerNewTabId: () => false,
}));

vi.doMock('@/components/EmptyEditorState', () => ({
  EmptyEditorState: ({ agentsOpen }: { agentsOpen?: boolean }) => (
    <div data-testid="empty-editor-state" data-agents-open={String(agentsOpen === true)} />
  ),
}));

vi.doMock('@/components/EditorSkeleton', () => ({
  EditorSkeleton: () => <div data-testid="editor-skeleton" />,
}));

let extraPaneTarget: typeof SKILL_FILE_DOC_CTX.activeTarget | null = null;

let editorWorkspaceMounts = 0;
vi.doMock('./EditorWorkspace', () => ({
  EditorWorkspace: ({
    renderHeader,
    renderPane,
  }: {
    renderHeader: (tabs: ReactNode) => ReactNode;
    renderPane: (context: {
      pane: { id: string; activeTarget?: typeof SKILL_FILE_DOC_CTX.activeTarget };
      isFocused: boolean;
      activityPath: string | null;
    }) => ReactNode;
  }) => {
    useEffect(() => {
      editorWorkspaceMounts += 1;
    }, []);
    return (
      <>
        {renderHeader(<div data-testid="workspace-tabs" />)}
        <div data-testid="focused-test-pane">
          {renderPane({
            pane: { id: 'pane-test' },
            isFocused: true,
            activityPath: null,
          })}
        </div>
        {extraPaneTarget ? (
          <div data-testid="unfocused-test-pane">
            {renderPane({
              pane: { id: 'pane-unfocused', activeTarget: extraPaneTarget },
              isFocused: false,
              activityPath: null,
            })}
          </div>
        ) : null}
      </>
    );
  },
}));

type MockLayout = Record<string, number>;

const INNER_LAYOUT_DOC_CLOSED: MockLayout = { 'workspace-main': 100, 'doc-panel': 0 };
const WORKSPACE_WIDTH_PX = 1360;
const WORKSPACE_HEIGHT_PX = 800;
let innerLayout: MockLayout = { ...INNER_LAYOUT_DOC_CLOSED };
let innerSetLayoutCalls: MockLayout[] = [];
let innerSetLayoutPx: number[] = [];
let innerOnLayoutChange: ((layout: MockLayout) => void) | null = null;
let panelIsCollapsed = false;
let mockEditorUnitPx = 1360;
let mockFileListPx = 0;
let mockPanelPercentage: number | null = null;
let mockPanelPx: number | null = null;
let deliverDocPanelResizeAfterLayout = false;
let refuseNextInnerLayoutWrite = false;
let refuseInnerLayoutWrites = false;
let innerLayoutWriteError: Error | null = null;
let innerLayoutReads = 0;
let lastDeliveredDocPanelSize: { asPercentage: number; inPixels: number } | null = null;

beforeEach(() => {
  mockPanelPercentage = null;
  mockPanelPx = null;
  innerLayout = { ...INNER_LAYOUT_DOC_CLOSED };
  innerSetLayoutCalls = [];
  innerSetLayoutPx = [];
  innerOnLayoutChange = null;
  deliverDocPanelResizeAfterLayout = false;
  refuseNextInnerLayoutWrite = false;
  refuseInnerLayoutWrites = false;
  innerLayoutWriteError = null;
  innerLayoutReads = 0;
  lastDeliveredDocPanelSize = null;
  mockFileListPx = 0;
  conflictedPath = null;
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (!this.hasAttribute('data-dock-workspace')) return measure.call(this);
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: WORKSPACE_WIDTH_PX,
      bottom: WORKSPACE_HEIGHT_PX,
      width: WORKSPACE_WIDTH_PX,
      height: WORKSPACE_HEIGHT_PX,
      toJSON() {},
    } as DOMRect;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const renderedInnerPanelIds = () =>
  [...screen.getByTestId('resizable-group-inner').children].map((el) => el.id).filter(Boolean);
const innerRowWithDoc = (docPx: number, editorColumnPx: number): MockLayout => ({
  'workspace-main': 100 - (docPx / editorColumnPx) * 100,
  'doc-panel': (docPx / editorColumnPx) * 100,
});
function lastInnerWritePx(id: string): number | null {
  const layout = innerSetLayoutCalls.at(-1);
  const px = innerSetLayoutPx.at(-1);
  const pct = layout?.[id];
  return pct == null || px == null ? null : (pct / 100) * px;
}

function innerRowPx(): number {
  return Math.max(0, mockEditorUnitPx - mockFileListPx);
}

function mockedPanelWidthPx(element: HTMLElement): number {
  if (element.id !== '') return ((innerLayout[element.id] ?? 0) / 100) * innerRowPx();
  let claimedPercentage = 0;
  for (const sibling of element.parentElement?.querySelectorAll<HTMLElement>(
    ':scope > [data-panel]',
  ) ?? []) {
    if (sibling.id !== '') claimedPercentage += innerLayout[sibling.id] ?? 0;
  }
  return (Math.max(0, 100 - claimedPercentage) / 100) * innerRowPx();
}

function measureMockedPanel(element: HTMLDivElement | null) {
  if (element == null) return;
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => {
      const width = mockedPanelWidthPx(element);
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0 };
    },
  });
  Object.defineProperty(element, 'offsetWidth', {
    configurable: true,
    get: () => Math.round(mockedPanelWidthPx(element)),
  });
}

function docPanelSizeFromRow() {
  const pct = innerLayout['doc-panel'] ?? 0;
  return { asPercentage: pct, inPixels: (pct / 100) * innerRowPx() };
}

const innerGroupHandle = {
  getLayout: () => {
    innerLayoutReads += 1;
    return innerLayout;
  },
  setLayout: (layout: MockLayout) => {
    innerSetLayoutCalls.push(layout);
    innerSetLayoutPx.push(innerRowPx());
    if (innerLayoutWriteError !== null) throw innerLayoutWriteError;
    if (refuseInnerLayoutWrites) return;
    if (refuseNextInnerLayoutWrite) {
      refuseNextInnerLayoutWrite = false;
      return;
    }
    innerLayout = layout;
    if (!deliverDocPanelResizeAfterLayout) return;
    const size = docPanelSizeFromRow();
    if (
      lastDeliveredDocPanelSize?.asPercentage === size.asPercentage &&
      lastDeliveredDocPanelSize.inPixels === size.inPixels
    ) {
      return;
    }
    lastDeliveredDocPanelSize = size;
    panelIsCollapsed = size.asPercentage === 0;
    panelOnResizeById.get('doc-panel')?.(size);
  },
};

vi.doMock('react-resizable-panels', () => ({
  usePanelRef: () => ({
    current: {
      collapse: () => {},
      expand: () => {},
      getSize: () => {
        const fromRow = docPanelSizeFromRow();
        return {
          asPercentage: mockPanelPercentage ?? fromRow.asPercentage,
          inPixels: mockPanelPx ?? fromRow.inPixels,
        };
      },
      isCollapsed: () =>
        deliverDocPanelResizeAfterLayout ? innerLayout['doc-panel'] === 0 : panelIsCollapsed,
    },
  }),
  useGroupRef: () => useRef<typeof innerGroupHandle | null>(null),
}));

vi.doMock('@/components/ui/resizable', () => ({
  ResizablePanelGroup: ({
    children,
    onLayoutChange,
    groupRef,
    'data-editor-row': row,
    'data-dragging': dragging,
  }: {
    children: ReactNode;
    onLayoutChange?: (layout: MockLayout) => void;
    groupRef?: { current: typeof innerGroupHandle | null };
    'data-editor-row'?: string;
    'data-dragging'?: boolean;
  }) => {
    if (groupRef != null) groupRef.current = innerGroupHandle;
    innerOnLayoutChange = onLayoutChange ?? null;
    return (
      <div
        data-testid="resizable-group-inner"
        data-group="true"
        data-editor-row={row}
        data-dragging={dragging || undefined}
        data-slot="resizable-panel-group"
      >
        {children}
      </div>
    );
  },
  ResizablePanel: ({
    children,
    id,
    minSize,
    maxSize,
    onResize,
    role,
    'aria-label': ariaLabel,
    inert,
    style,
  }: {
    children: ReactNode;
    style?: CSSProperties;
    id?: string;
    minSize?: string | number;
    maxSize?: string | number;
    onResize?: (size: { asPercentage: number; inPixels: number }) => void;
    role?: string;
    'aria-label'?: string;
    inert?: boolean;
  }) => {
    if (id != null) panelOnResizeById.set(id, onResize ?? null);
    return (
      <div
        id={id}
        {...(role == null ? {} : { role, 'aria-label': ariaLabel })}
        inert={inert}
        style={style}
        data-panel="true"
        data-slot="resizable-panel"
        ref={measureMockedPanel}
        data-min-size={minSize}
        data-max-size={maxSize}
      >
        {children}
      </div>
    );
  },
  ResizableHandle: ({
    onPointerDown,
    ...props
  }: {
    onPointerDown?: (e: unknown) => void;
    'aria-controls'?: string;
    'aria-label'?: string;
    'data-agents-panel-resize-handle'?: string;
    'data-doc-panel-handle'?: string;
    'data-terminal-panel-handle'?: string;
    style?: CSSProperties;
  }) => (
    <hr
      style={props.style}
      aria-controls={props['aria-controls']}
      aria-label={props['aria-label']}
      aria-valuenow={50}
      data-testid="resizable-handle"
      data-agents-panel-resize-handle={props['data-agents-panel-resize-handle']}
      data-doc-panel-handle={props['data-doc-panel-handle']}
      data-terminal-panel-handle={props['data-terminal-panel-handle']}
      onPointerDown={onPointerDown}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- mirrors react-resizable-panels' Separator, which renders tabIndex 0; a focusable separator is a widget.
      tabIndex={0}
    />
  ),
}));

vi.doMock('@/hooks/use-document-stats', () => ({
  useDocumentStats: () => null,
}));

let conflictedPath: string | null = null;
vi.doMock('@/hooks/use-conflicts', () => ({
  useDocConflict: (documentPath: string | null) =>
    documentPath != null && documentPath === conflictedPath
      ? {
          file: `${documentPath}.md`,
          documentPath,
          detectedAt: '2026-09-25T00:00:00.000Z',
          conflict: 'merge-native',
        }
      : null,
  useConflicts: () => ({
    conflicts: [],
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));

vi.doMock('@/presence/use-sync-status', () => ({
  useSyncStatus: () => 'synced',
}));

vi.doMock('@/components/FolderOverview', () => ({
  FolderOverview: ({ folderPath }: { folderPath: string }) => (
    <div data-testid="folder-overview">{folderPath}</div>
  ),
}));

vi.doMock('./BottomComposer', () => ({
  BottomComposer: ({
    documentPath,
    folderPath,
  }: {
    documentPath?: string | null;
    folderPath?: string;
  }) => (
    <div
      data-testid="bottom-composer"
      data-doc={documentPath ?? ''}
      data-folder={folderPath ?? ''}
    />
  ),
}));

vi.doMock('@/components/AssetPreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/AssetPreview')>()),
  AssetPreview: ({ assetPath }: { assetPath: string }) => (
    <div data-testid="asset-preview">{assetPath}</div>
  ),
}));

vi.doMock('@/components/LargeFileEditorState', () => ({
  LargeFileView: ({ documentPath }: { documentPath: string }) => (
    <div data-testid="large-file-state">{documentPath}</div>
  ),
}));

vi.doMock('./EditorFooter', () => ({
  EditorFooter: () => <div data-testid="editor-footer" />,
}));

vi.doMock('@/components/DocPanelToggle', () => ({
  DocPanelToggle: ({
    isPanelCollapsed,
    onTogglePanel,
  }: {
    isPanelCollapsed: boolean;
    onTogglePanel: () => void;
  }) => (
    <button
      type="button"
      data-doc-panel-toggle=""
      aria-controls="doc-panel"
      aria-expanded={!isPanelCollapsed}
      aria-label={isPanelCollapsed ? 'Show panel' : 'Hide panel'}
      onClick={onTogglePanel}
    />
  ),
}));

const { EditorArea: DockedEditorArea } = await import('./EditorArea');
const { FileSidebarProvider } = await import('@/components/FileSidebarProvider');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { PageListProvider } = await import('@/components/PageListContext');
const { SingleFileModeProvider } = await import('@/lib/single-file-mode');
const { emitLocalMenuAction } = await import('@/lib/local-menu-action-bus');
const { requestDocPanelTab } = await import('./doc-panel-events');

const RIGHT_TERMINAL_TREE = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end', 0.3);

type DockedEditorAreaProps = ComponentProps<typeof DockedEditorArea>;
type EditorAreaProps = Omit<DockedEditorAreaProps, 'dockTree' | 'onDockTreeChange'> &
  Partial<Pick<DockedEditorAreaProps, 'dockTree' | 'onDockTreeChange'>>;

function EditorArea({
  dockTree = DEFAULT_DOCK_TREE,
  onDockTreeChange = () => {},
  ...props
}: EditorAreaProps) {
  return <DockedEditorArea dockTree={dockTree} onDockTreeChange={onDockTreeChange} {...props} />;
}

function TestProviders({ children }: { children: ReactNode }) {
  return (
    <FileSidebarProvider>
      <TooltipProvider>{children}</TooltipProvider>
    </FileSidebarProvider>
  );
}

function render(ui: ReactNode) {
  return rtlRender(ui, { wrapper: TestProviders });
}

function renderEditorArea() {
  return render(
    <EditorArea
      editorMode="wysiwyg"
      onModeChange={() => {}}
      activeTab="timeline"
      onActiveTabChange={() => {}}
    />,
  );
}

describe.each(['sqlite', 'cloud-in-electron'] as const)(
  'global skill authoring navigation (%s)',
  (runtime) => {
    let createdSkillInput: unknown;
    const previousDesktop = Object.getOwnPropertyDescriptor(window, 'okDesktop');

    beforeEach(async () => {
      const { setBrainRuntime } = await import('@/lib/runtime-profile');
      const { deviceSkill, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
      cleanup();
      skillFileText = '# Stored\n';
      docCtx = SKILL_FILE_DOC_CTX;
      extraPaneTarget = null;
      createdSkillInput = undefined;
      openTarget.mockImplementation((target) => {
        if (target.kind !== 'skill-file') throw new Error('expected a skill file target');
        docCtx = { ...EMPTY_DOC_CTX, activeTarget: target };
      });
      if (runtime === 'cloud-in-electron') {
        Object.defineProperty(window, 'okDesktop', {
          configurable: true,
          value: {
            agents: {
              endpoint: async () => ({
                brainId: null,
                endpoint: { apiBase: 'http://localhost:5173/', token: 'test' },
              }),
            },
            config: { mcpLauncher: 'cloud', mode: 'editor' },
          },
        });
      } else {
        Reflect.deleteProperty(window, 'okDesktop');
      }
      setBrainRuntime(true);
      serveDeviceSkills().answerLocal('device.skills.replace', async (request) => {
        createdSkillInput = {
          route: `${request.method} ${new URL(request.url).pathname}`,
          body: await request.json(),
        };
        return deviceSkill('blank-skill');
      });
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input, window.location.href);
        if (url.pathname.endsWith('/skills')) {
          return Response.json({ skills: [], truncated: false });
        }
        throw new Error(`unexpected skill request: ${url.pathname}`);
      });
    });

    afterEach(async () => {
      const { setBrainRuntime } = await import('@/lib/runtime-profile');
      cleanup();
      vi.unstubAllGlobals();
      openTarget.mockReset();
      skillFileText = '# Stored\n';
      docCtx = FOLDER_DOC_CTX;
      extraPaneTarget = null;
      setBrainRuntime(false);
      if (previousDesktop) Object.defineProperty(window, 'okDesktop', previousDesktop);
      else Reflect.deleteProperty(window, 'okDesktop');
    });

    test('creating a blank global skill opens source without an extra Edit action', async () => {
      const { useCreateBlankSkill } = await import('@/hooks/use-create-blank-skill');
      docCtx = EMPTY_DOC_CTX;
      skillFileText = '---\nname: blank-skill\ndescription: Start writing.\n---\n';
      const view = renderEditorArea();
      const { result } = renderHook(() => useCreateBlankSkill());
      await act(async () => {
        await result.current.createBlank('global', {
          name: 'blank-skill',
          description: 'Start writing.',
        });
      });
      expect(createdSkillInput).toEqual({
        route: 'PUT /v1/local/device/skills/blank-skill',
        body: {
          createOnly: true,
          frontmatter: { name: 'blank-skill', description: 'Start writing.' },
          body: '',
        },
      });
      rerenderArea(view);
      await waitFor(() => expect(view.container.querySelector('.cm-editor')).not.toBeNull());
      expect(screen.getByRole('button', { name: 'Preview', exact: true })).toBeDefined();
    });

    test('ordinary blank global skills open in Preview', async () => {
      const { useOpenSkill } = await import('@/hooks/use-open-skill');
      docCtx = EMPTY_DOC_CTX;
      skillFileText = '---\nname: blank-skill\ndescription: Start writing.\n---\n';
      const view = renderEditorArea();
      const { result } = renderHook(() => useOpenSkill());
      act(() => result.current('global', 'blank-skill'));
      rerenderArea(view);
      await screen.findByText('Start writing.');
      expect(screen.getByRole('button', { name: 'Edit', exact: true })).toBeDefined();
      expect(view.container.querySelector('.cm-editor')).toBeNull();
    });

    function skillEditor(container: HTMLElement): EditorView {
      const element = container.querySelector<HTMLElement>('.cm-editor');
      if (!element) throw new Error('skill source editor must be mounted');
      const editor = EditorView.findFromDOM(element);
      if (!editor) throw new Error('skill source editor must have an EditorView');
      return editor;
    }

    function rerenderArea(view: ReturnType<typeof renderEditorArea>): void {
      view.rerender(
        <EditorArea
          editorMode="wysiwyg"
          onModeChange={() => {}}
          activeTab="timeline"
          onActiveTabChange={() => {}}
        />,
      );
    }

    test('returning to a retained draft preserves the selected source mode', async () => {
      const view = renderEditorArea();
      await screen.findByRole('heading', { name: 'Stored' });
      fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
      await waitFor(() =>
        expect(skillEditor(view.container).state.doc.toString()).toBe('# Stored\n'),
      );
      const editor = skillEditor(view.container);
      act(() =>
        editor.dispatch({
          changes: { from: editor.state.doc.length, insert: '\n## Kept draft\n' },
        }),
      );
      expect(screen.getByRole('button', { name: 'Save', exact: true })).toHaveProperty(
        'disabled',
        false,
      );
      docCtx = FOLDER_DOC_CTX;
      rerenderArea(view);
      await screen.findByTestId('folder-overview');
      expect(view.container.querySelector('.cm-editor')).toBeNull();
      docCtx = SKILL_FILE_DOC_CTX;
      rerenderArea(view);
      await waitFor(() => expect(view.container.querySelector('.cm-editor')).not.toBeNull());
      expect(skillEditor(view.container).state.doc.toString()).toBe('# Stored\n\n## Kept draft\n');
      expect(screen.getByRole('button', { name: 'Save', exact: true })).toHaveProperty(
        'disabled',
        false,
      );
    });

    test('returning to a retained draft preserves an explicitly selected dirty Preview', async () => {
      const view = renderEditorArea();
      await screen.findByRole('heading', { name: 'Stored' });
      fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
      await waitFor(() =>
        expect(skillEditor(view.container).state.doc.toString()).toBe('# Stored\n'),
      );
      const editor = skillEditor(view.container);
      act(() =>
        editor.dispatch({
          changes: { from: editor.state.doc.length, insert: '\n## Kept draft\n' },
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Preview', exact: true }));
      await screen.findByRole('heading', { name: 'Kept draft' });
      docCtx = FOLDER_DOC_CTX;
      rerenderArea(view);
      await screen.findByTestId('folder-overview');
      expect(screen.queryByRole('heading', { name: 'Kept draft' })).toBeNull();
      docCtx = SKILL_FILE_DOC_CTX;
      rerenderArea(view);
      await screen.findByRole('heading', { name: 'Kept draft' });
      expect(view.container.querySelector('.cm-editor')).toBeNull();
      expect(screen.getByRole('button', { name: 'Save', exact: true })).toHaveProperty(
        'disabled',
        false,
      );
    });

    test('split panes retain different draft views after a tab return', async () => {
      extraPaneTarget = SKILL_FILE_DOC_CTX.activeTarget;
      const view = renderEditorArea();
      await waitFor(() =>
        expect(screen.getAllByRole('heading', { name: 'Stored' })).toHaveLength(2),
      );
      const firstEdit = screen.getAllByRole('button', { name: 'Edit', exact: true })[0];
      if (!firstEdit) throw new Error('focused pane Edit action must mount');
      fireEvent.click(firstEdit);
      await waitFor(() => expect(view.container.querySelectorAll('.cm-editor')).toHaveLength(1));
      const editor = skillEditor(view.container);
      act(() =>
        editor.dispatch({
          changes: { from: editor.state.doc.length, insert: '\n## Separate views\n' },
        }),
      );
      await screen.findByRole('heading', { name: 'Separate views' });
      fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
      await waitFor(() => expect(view.container.querySelectorAll('.cm-editor')).toHaveLength(2));
      const secondPreview = screen.getAllByRole('button', { name: 'Preview', exact: true })[1];
      if (!secondPreview) throw new Error('unfocused pane Preview action must mount');
      fireEvent.click(secondPreview);
      await screen.findByRole('heading', { name: 'Separate views' });
      docCtx = FOLDER_DOC_CTX;
      rerenderArea(view);
      await screen.findByTestId('folder-overview');
      expect(view.container.querySelector('.cm-editor')).toBeNull();
      docCtx = SKILL_FILE_DOC_CTX;
      rerenderArea(view);
      await waitFor(() => expect(view.container.querySelectorAll('.cm-editor')).toHaveLength(1));
      expect(skillEditor(view.container).state.doc.toString()).toBe(
        '# Stored\n\n## Separate views\n',
      );
      expect(screen.getAllByRole('heading', { name: 'Separate views' })).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Edit', exact: true })).toBeDefined();
      expect(screen.getByRole('button', { name: 'Preview', exact: true })).toBeDefined();
    });
  },
);

test('an unfocused split pane shows the unsaved skill file draft', async () => {
  const { setBrainRuntime } = await import('@/lib/runtime-profile');
  const { serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
  docCtx = SKILL_FILE_DOC_CTX;
  extraPaneTarget = SKILL_FILE_DOC_CTX.activeTarget;
  setBrainRuntime(true);
  serveDeviceSkills();
  try {
    renderEditorArea();
    await waitFor(() => expect(screen.getAllByRole('heading', { name: 'Stored' })).toHaveLength(2));
    const editButtons = screen.getAllByRole('button', { name: 'Edit', exact: true });
    expect(editButtons).toHaveLength(2);
    for (const button of editButtons) fireEvent.click(button);
    await waitFor(() => expect(document.querySelectorAll('.cm-editor')).toHaveLength(2));
    const editors = document.querySelectorAll<HTMLElement>('.cm-editor');
    const focusedElement = editors[0];
    const unfocusedElement = editors[1];
    if (!focusedElement || !unfocusedElement) throw new Error('both skill file editors must mount');
    const focused = EditorView.findFromDOM(focusedElement);
    const unfocused = EditorView.findFromDOM(unfocusedElement);
    if (!focused || !unfocused) throw new Error('both skill file editors must mount');

    act(() => focused.dispatch({ changes: { from: focused.state.doc.length, insert: 'draft' } }));

    await waitFor(() => expect(unfocused.state.doc.toString()).toBe('# Stored\ndraft'));
  } finally {
    cleanup();
    setBrainRuntime(false);
    extraPaneTarget = null;
    docCtx = FOLDER_DOC_CTX;
  }
});

test('undo in a receiving skill pane preserves the other pane draft and its caret', async () => {
  const { setBrainRuntime } = await import('@/lib/runtime-profile');
  const { serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
  docCtx = SKILL_FILE_DOC_CTX;
  extraPaneTarget = SKILL_FILE_DOC_CTX.activeTarget;
  setBrainRuntime(true);
  serveDeviceSkills();
  try {
    renderEditorArea();
    await waitFor(() => expect(screen.getAllByRole('heading', { name: 'Stored' })).toHaveLength(2));
    const editButtons = screen.getAllByRole('button', { name: 'Edit', exact: true });
    expect(editButtons).toHaveLength(2);
    for (const button of editButtons) fireEvent.click(button);
    await waitFor(() => expect(document.querySelectorAll('.cm-editor')).toHaveLength(2));
    const editors = document.querySelectorAll<HTMLElement>('.cm-editor');
    const sender = editors[0] && EditorView.findFromDOM(editors[0]);
    const receiver = editors[1] && EditorView.findFromDOM(editors[1]);
    if (!sender || !receiver) throw new Error('both skill file editors must mount');

    act(() => receiver.dispatch({ selection: { anchor: 2 } }));
    act(() => sender.dispatch({ changes: { from: sender.state.doc.length, insert: 'draft' } }));
    await waitFor(() => expect(receiver.state.doc.toString()).toBe('# Stored\ndraft'));

    expect(receiver.state.selection.main.head).toBe(2);
    act(() => {
      undo(receiver);
    });
    expect(receiver.state.doc.toString()).toBe('# Stored\ndraft');
    expect(sender.state.doc.toString()).toBe('# Stored\ndraft');

    act(() => receiver.dispatch({ changes: { from: receiver.state.doc.length, insert: '-own' } }));
    await waitFor(() => expect(sender.state.doc.toString()).toBe('# Stored\ndraft-own'));
    act(() => {
      undo(receiver);
    });
    await waitFor(() => expect(sender.state.doc.toString()).toBe('# Stored\ndraft'));
    expect(receiver.state.doc.toString()).toBe('# Stored\ndraft');
  } finally {
    cleanup();
    setBrainRuntime(false);
    extraPaneTarget = null;
    docCtx = FOLDER_DOC_CTX;
  }
});
function dockUnit(pane: PaneId): HTMLElement {
  const unit = document.querySelector<HTMLElement>(`[data-dock-unit="${pane}"]`);
  if (unit == null) throw new Error(`the ${pane} unit is absent`);
  return unit;
}

function unitPx(
  pane: PaneId,
  property: 'width' | 'height' | 'insetInlineStart' | 'insetBlockStart',
): number {
  return Number.parseFloat(dockUnit(pane).style[property]);
}

function dockSeam(name: string): HTMLElement {
  const seam = screen.getByRole('separator', { name });
  if (!seam.hasAttribute('data-dock-seam')) throw new Error(`${name} is not a dock seam`);
  return seam;
}

function paneCard(pane: PaneId): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-slot="pane-card"][data-pane="${pane}"]`);
}

function terminalMount(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-terminal-panel-mount]');
}

function agentsMount(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-agents-panel-mount]');
}

const flushFrame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

describe('EditorArea empty-state terminal host', () => {
  beforeEach(() => {
    cleanup();
    docCtx = EMPTY_DOC_CTX;
  });

  test('places the terminal unit beside the empty state when a terminal bridge is present', () => {
    render(
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        terminalBridge={{} as never}
        terminalVisible
      />,
    );

    const emptyState = screen.getByTestId('empty-editor-state');
    expect(dockUnit('editor').contains(emptyState)).toBe(true);
    expect(emptyState.getAttribute('data-agents-open')).toBe('false');
    expect(dockUnit('terminal').hidden).toBe(false);
    expect(dockUnit('terminal').contains(terminalMount())).toBe(true);
  });

  test('renders the empty state with no terminal unit on the web host', () => {
    render(
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
      />,
    );

    expect(dockUnit('terminal').hidden).toBe(true);
    expect(terminalMount()).toBeNull();
    const emptyState = screen.getByTestId('empty-editor-state');
    expect(emptyState.getAttribute('data-agents-open')).toBe('false');
  });
});

describe('EditorArea document panel slot', () => {
  const setViewportWidth = (px: number) => {
    Object.defineProperty(window, 'innerWidth', {
      value: px,
      configurable: true,
      writable: true,
    });
  };

  const baseProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
    terminalBridge: {} as never,
  } as const;

  const pctOf = (px: number) => (px / mockEditorUnitPx) * 100;

  const controlAnimationFrames = () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    let timestamp = performance.now();
    const requestSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextId;
        nextId += 1;
        callbacks.set(id, callback);
        return id;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      callbacks.delete(id);
    });
    return {
      pendingCount: () => callbacks.size,
      run: (count: number, frameDurationMs = 1000 / 60) => {
        for (let index = 0; index < count; index += 1) {
          const next = callbacks.entries().next().value;
          if (next == null) return;
          const [id, callback] = next;
          callbacks.delete(id);
          timestamp += frameDurationMs;
          act(() => callback(timestamp));
        }
      },
      restore: () => {
        requestSpy.mockRestore();
        cancelSpy.mockRestore();
      },
    };
  };

  const exhaustionReports = () => {
    const reports: Record<string, unknown>[] = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      const text = String(message);
      if (!text.startsWith('{')) return;
      const report = JSON.parse(text) as Record<string, unknown>;
      if (report.event === 'rail-layout-retry-exhausted') reports.push(report);
    });
    return reports;
  };

  const BLOCKED_INNER_ROW: MockLayout = { 'workspace-main': 100 };

  const expectPinRetryWaitingOnAFrame = (frames: ReturnType<typeof controlAnimationFrames>) => {
    const reads = innerLayoutReads;
    frames.run(frames.pendingCount());
    expect(innerLayoutReads).toBeGreaterThan(reads);
  };

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = EMPTY_DOC_CTX;
    panelIsCollapsed = false;
    mockEditorUnitPx = 1360;
  });

  test('opens the collapsed doc panel from the toggle', () => {
    setViewportWidth(1024);
    docCtx = DOC_LIVE_CTX;
    render(<EditorArea {...baseProps} />);
    innerSetLayoutCalls = [];

    act(() => emitLocalMenuAction('toggle-doc-panel'));

    const correctedInner = innerSetLayoutCalls.at(-1);
    expect(correctedInner?.['doc-panel']).toBeCloseTo(pctOf(320), 3);
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
    expect(correctedInner?.['workspace-main']).toBeCloseTo(100 - pctOf(320), 3);
  });

  test('a second toggle re-opens the doc panel the first toggle collapsed', () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    render(<EditorArea {...baseProps} />);
    innerLayout = { 'workspace-main': 75, 'doc-panel': 25 };
    innerSetLayoutCalls = [];

    act(() => emitLocalMenuAction('toggle-doc-panel'));
    expect(innerSetLayoutCalls.at(-1)?.['doc-panel']).toBe(0);

    act(() => emitLocalMenuAction('toggle-doc-panel'));
    expect(innerSetLayoutCalls.at(-1)?.['doc-panel']).toBeCloseTo(pctOf(320), 3);
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
  });

  test('showing or hiding the agents pane keeps the side panel at its pixel width', async () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    innerLayout = innerRowWithDoc(320, 1360);
    const view = render(<EditorArea {...baseProps} />);
    await act(async () => {});

    innerSetLayoutCalls = [];
    mockEditorUnitPx = 966;
    view.rerender(<EditorArea {...baseProps} agentsVisible />);
    await act(async () => {});
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);

    innerSetLayoutCalls = [];
    mockEditorUnitPx = 1360;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
  });

  test('showing or hiding the agents pane keeps a hidden side panel hidden', async () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    innerLayout = innerRowWithDoc(320, 1360);
    const view = render(<EditorArea {...baseProps} />);
    await act(async () => {});
    act(() => emitLocalMenuAction('toggle-doc-panel'));
    expect(innerLayout['doc-panel']).toBe(0);
    const editorWidth = unitPx('editor', 'width');

    mockEditorUnitPx = 966;
    view.rerender(<EditorArea {...baseProps} agentsVisible />);
    await act(async () => {});
    expect(unitPx('editor', 'width')).toBeLessThan(editorWidth);
    expect(innerLayout['doc-panel']).toBe(0);

    mockEditorUnitPx = 1360;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});
    expect(unitPx('editor', 'width')).toBe(editorWidth);
    expect(innerLayout['doc-panel']).toBe(0);
  });

  test('the side panel row keeps one panel-ID set from a document to a new tab', () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    const view = render(<EditorArea {...baseProps} agentsVisible />);
    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);

    docCtx = EMPTY_DOC_CTX;
    view.rerender(<EditorArea {...baseProps} agentsVisible />);

    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
    expect(document.getElementById('doc-panel')?.textContent).toBe('');
  });

  test('the side panel row keeps one panel-ID set across every view kind', () => {
    setViewportWidth(1400);
    for (const ctx of [
      DOC_LIVE_CTX,
      EMPTY_DOC_CTX,
      FOLDER_DOC_CTX,
      ASSET_DOC_CTX,
      LARGE_FILE_DOC_CTX,
    ]) {
      cleanup();
      docCtx = ctx;
      render(<EditorArea {...baseProps} agentsVisible />);
      expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
    }
  });

  test('an empty slot is clamped out of flex flow', () => {
    setViewportWidth(1400);
    docCtx = LARGE_FILE_DOC_CTX;
    const view = render(<EditorArea {...baseProps} agentsVisible />);
    expect(document.getElementById('doc-panel')?.dataset.maxSize).toBe('0px');

    docCtx = DOC_LIVE_CTX;
    view.rerender(<EditorArea {...baseProps} agentsVisible />);
    expect(document.getElementById('doc-panel')?.dataset.maxSize).toBe('600px');
  });

  test('the mid-session load gap keeps the panel-ID set and fills the slot', () => {
    setViewportWidth(1400);
    docCtx = FOLDER_LIVE_CTX;
    const view = render(<EditorArea {...baseProps} agentsVisible />);
    window.location.hash = '#/incoming-doc';
    docCtx = DOC_COLD_CTX;
    view.rerender(<EditorArea {...baseProps} agentsVisible />);

    expect(screen.getByTestId('editor-skeleton')).toBeTruthy();
    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
    expect(document.getElementById('doc-panel')?.childElementCount).toBe(1);
    window.location.hash = '';
  });

  test('a document arriving opens the side panel even when the first write is refused', async () => {
    setViewportWidth(1400);
    const view = render(<EditorArea {...baseProps} />);
    await act(async () => {});
    innerSetLayoutCalls = [];

    refuseNextInnerLayoutWrite = true;
    docCtx = DOC_LIVE_CTX;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});
    await flushFrame();

    expect(innerSetLayoutCalls.length).toBeGreaterThanOrEqual(2);
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
    expect(((innerLayout['doc-panel'] ?? 0) / 100) * innerRowPx()).toBeCloseTo(320, 3);
  });

  test('a side panel pin that never lands reports the width it aimed for and the width it got', async () => {
    setViewportWidth(1400);
    const view = render(<EditorArea {...baseProps} />);
    await act(async () => {});
    const reports = exhaustionReports();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(performance.now());
      return 1;
    });

    refuseInnerLayoutWrites = true;
    docCtx = DOC_LIVE_CTX;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});

    expect(reports).toEqual([
      expect.objectContaining({
        decision: 'sync-doc-presence',
        targetWidthPx: 320,
        cause: 'width-missed',
        pinnedWidthPx: 320,
        landedWidthPx: 0,
      }),
    ]);
  });

  test('a side panel pin whose write keeps throwing reports the error it threw', async () => {
    setViewportWidth(1400);
    const view = render(<EditorArea {...baseProps} />);
    await act(async () => {});
    const reports = exhaustionReports();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(performance.now());
      return 1;
    });

    innerLayoutWriteError = new Error('Layout not found for Panel doc-panel');
    docCtx = DOC_LIVE_CTX;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});

    expect(reports).toEqual([
      expect.objectContaining({
        decision: 'sync-doc-presence',
        cause: 'write-threw',
        writeError: 'Layout not found for Panel doc-panel',
      }),
    ]);
  });

  test('a side panel pin that stays blocked reports once at its deadline, with no frame to run', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setViewportWidth(1400);
    const frames = controlAnimationFrames();
    const reports = exhaustionReports();
    try {
      const view = render(<EditorArea {...baseProps} />);
      innerLayout = { ...BLOCKED_INNER_ROW };
      docCtx = DOC_LIVE_CTX;
      view.rerender(<EditorArea {...baseProps} />);
      expectPinRetryWaitingOnAFrame(frames);
      expect(reports).toEqual([]);

      act(() => vi.advanceTimersByTime(60_000));

      expect(reports).toEqual([
        expect.objectContaining({
          decision: 'sync-doc-presence',
          cause: 'layout-without-doc-panel',
        }),
      ]);
      frames.run(frames.pendingCount(), 61_000);
      act(() => vi.advanceTimersByTime(60_000));
      expect(reports).toHaveLength(1);
    } finally {
      cleanup();
      frames.restore();
      vi.useRealTimers();
    }
  });

  test('a newer side panel change replaces a pin still waiting on a frame', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setViewportWidth(1400);
    const frames = controlAnimationFrames();
    const reports = exhaustionReports();
    try {
      const view = render(<EditorArea {...baseProps} />);
      innerLayout = { ...BLOCKED_INNER_ROW };
      docCtx = DOC_LIVE_CTX;
      view.rerender(<EditorArea {...baseProps} />);
      expectPinRetryWaitingOnAFrame(frames);

      innerLayout = { 'workspace-main': 100, 'doc-panel': 0 };
      docCtx = EMPTY_DOC_CTX;
      view.rerender(<EditorArea {...baseProps} />);
      frames.run(frames.pendingCount(), 61_000);
      act(() => vi.advanceTimersByTime(60_000));

      expect(reports).toEqual([]);
    } finally {
      cleanup();
      frames.restore();
      vi.useRealTimers();
    }
  });

  test('unmounting cancels a side panel pin still waiting on a frame', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setViewportWidth(1400);
    const frames = controlAnimationFrames();
    const reports = exhaustionReports();
    try {
      const view = render(<EditorArea {...baseProps} />);
      innerLayout = { ...BLOCKED_INNER_ROW };
      docCtx = DOC_LIVE_CTX;
      view.rerender(<EditorArea {...baseProps} />);
      expectPinRetryWaitingOnAFrame(frames);

      act(() => view.unmount());
      frames.run(frames.pendingCount(), 61_000);
      act(() => vi.advanceTimersByTime(60_000));

      expect(reports).toEqual([]);
    } finally {
      frames.restore();
      vi.useRealTimers();
    }
  });

  test('a side panel pin waits out a handle drag without writing or spending its retries, then lands', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setViewportWidth(1400);
    const frames = controlAnimationFrames();
    const reports = exhaustionReports();
    try {
      const failing = render(<EditorArea {...baseProps} />);
      refuseInnerLayoutWrites = true;
      docCtx = DOC_LIVE_CTX;
      failing.rerender(<EditorArea {...baseProps} />);
      const FAILING_PIN_FRAME_CEILING = 10_000;
      let framesToGiveUp = 0;
      while (reports.length === 0 && frames.pendingCount() > 0) {
        if (framesToGiveUp === FAILING_PIN_FRAME_CEILING) {
          throw new Error(
            `a pin whose writes are refused was still retrying after ${FAILING_PIN_FRAME_CEILING} frames`,
          );
        }
        frames.run(1, 0);
        framesToGiveUp += 1;
      }
      expect(reports).toHaveLength(1);
      failing.unmount();
      reports.length = 0;
      refuseInnerLayoutWrites = false;

      innerLayout = innerRowWithDoc(320, 1360);
      const view = render(<EditorArea {...baseProps} />);
      const handle = document.getElementById('doc-panel')?.previousElementSibling;
      if (!(handle instanceof HTMLElement)) throw new Error('doc-panel resize handle not found');
      act(() => {
        fireEvent.pointerDown(handle, { pointerId: 1 });
      });
      innerSetLayoutCalls = [];

      docCtx = EMPTY_DOC_CTX;
      view.rerender(<EditorArea {...baseProps} />);
      frames.run(framesToGiveUp + 5, 0);
      expect(innerSetLayoutCalls).toEqual([]);
      expect(reports).toEqual([]);

      refuseInnerLayoutWrites = true;
      act(() => {
        fireEvent.pointerUp(window, { pointerId: 1 });
      });
      frames.run(1);
      expect(innerSetLayoutCalls.length).toBeGreaterThan(0);
      expect(reports).toEqual([]);

      refuseInnerLayoutWrites = false;
      frames.run(5);
      act(() => vi.advanceTimersByTime(60_000));

      expect(lastInnerWritePx('doc-panel')).toBe(0);
      expect(innerLayout['doc-panel']).toBe(0);
      expect(reports).toEqual([]);
    } finally {
      cleanup();
      frames.restore();
      vi.useRealTimers();
    }
  });

  test('emptying the slot hands its width to the editor; refilling takes it back', async () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    const view = render(<EditorArea {...baseProps} />);
    innerLayout = { 'workspace-main': 60, 'doc-panel': 40 };
    innerSetLayoutCalls = [];

    docCtx = LARGE_FILE_DOC_CTX;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});
    const emptied = innerSetLayoutCalls.at(-1);
    expect(emptied?.['doc-panel']).toBe(0);
    expect(emptied?.['workspace-main']).toBe(100);

    innerLayout = { 'workspace-main': 100, 'doc-panel': 0 };
    docCtx = DOC_LIVE_CTX;
    view.rerender(<EditorArea {...baseProps} />);
    await act(async () => {});
    const refilled = innerSetLayoutCalls.at(-1);
    expect(refilled?.['doc-panel']).toBeCloseTo(pctOf(320), 3);
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
    expect(refilled?.['workspace-main']).toBeCloseTo(100 - pctOf(320), 3);
  });

  describe('a file view', () => {
    const CLOUD_BRAIN_ID = '12345678-1234-4234-8234-123456789012';
    const FILE_PATH = 'images/diagram.png';
    const originalFetch = globalThis.fetch;
    const versionLists: string[] = [];

    beforeEach(() => {
      versionLists.length = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const asked = assetVersionsRequest(input);
        if (asked?.kind === 'lookup') return assetLookupAnswer(asked.path);
        if (asked?.kind === 'list') {
          versionLists.push(asked.assetId);
          return Response.json({
            items: [
              {
                brainId: CLOUD_BRAIN_ID,
                assetId: assetIdOf(FILE_PATH),
                version: versionIdOf('v1'),
                name: 'diagram.png',
                etag: `"sha256-${'a'.repeat(64)}"`,
                size: 10,
                contentType: 'image/png',
                source: 'upload',
                createdBy: null,
                actor: null,
                createdAt: '2026-10-22T12:00:00.000Z',
                current: true,
                restoredFrom: null,
              },
            ],
            nextCursor: null,
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof globalThis.fetch;
    });

    afterEach(async () => {
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      cleanup();
      globalThis.fetch = originalFetch;
      window.history.replaceState(null, '', '/');
      setBrowserBrainId(null);
    });

    test('on a cloud project fills the slot with the file’s Timeline and offers the panel toggle', async () => {
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      setViewportWidth(1400);
      window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
      setBrowserBrainId(CLOUD_BRAIN_ID);
      docCtx = ASSET_DOC_CTX;
      render(
        <TooltipProvider>
          <EditorArea {...baseProps} agentsVisible />
        </TooltipProvider>,
      );

      const panel = document.getElementById('doc-panel');
      expect(panel?.dataset.maxSize).toBe('600px');
      expect(within(panel as HTMLElement).getByRole('heading', { name: 'Timeline' })).toBeTruthy();
      expect(within(panel as HTMLElement).queryByRole('tab')).toBeNull();
      expect(document.querySelectorAll('[data-doc-panel-toggle]')).toHaveLength(1);
      expect(await within(panel as HTMLElement).findByTestId('file-version-row')).toBeTruthy();
      expect(versionLists).toContain(assetIdOf(FILE_PATH));
    });

    test('on a cloud project previews a version picked in the Timeline over the file’s viewer, outside the panel', async () => {
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      const previewed = versionIdOf('v1');
      const entry = (version: string, current: boolean) => ({
        brainId: CLOUD_BRAIN_ID,
        assetId: assetIdOf(FILE_PATH),
        version,
        name: 'diagram.png',
        etag: `"sha256-${version.padEnd(64, '0')}"`,
        size: 10,
        contentType: 'image/png',
        assetClass: 'png',
        source: 'upload',
        createdBy: null,
        actor: null,
        createdAt: '2026-10-22T12:00:00.000Z',
        current,
        restoredFrom: null,
      });
      const versionDownload = `/v1/brains/${CLOUD_BRAIN_ID}/assets/${assetIdOf(FILE_PATH)}/versions/${previewed}/download`;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), 'http://x');
        const asked = assetVersionsRequest(input);
        if (asked?.kind === 'lookup') return assetLookupAnswer(asked.path);
        if (asked?.kind === 'list' && asked.assetId === assetIdOf(FILE_PATH))
          return Response.json({
            items: [entry(versionIdOf('v2'), true), entry(previewed, false)],
            nextCursor: null,
          });
        const method = input instanceof Request ? input.method : (init?.method ?? 'GET');
        if (url.pathname === versionDownload)
          return new Response(null, { status: method === 'HEAD' ? 200 : 404 });
        return new Response(null, { status: 404 });
      }) as typeof globalThis.fetch;
      setViewportWidth(1400);
      window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
      setBrowserBrainId(CLOUD_BRAIN_ID);
      docCtx = ASSET_DOC_CTX;
      render(
        <TooltipProvider>
          <EditorArea {...baseProps} agentsVisible />
        </TooltipProvider>,
      );
      const panel = document.getElementById('doc-panel') as HTMLElement;
      const rows = await within(panel).findAllByTestId('file-version-row');

      fireEvent.click(rows[1] as HTMLElement);

      const preview = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(
          `[data-file-version-preview="${previewed}"]`,
        );
        if (found === null) throw new Error('no version preview');
        return found;
      });
      expect(panel.contains(preview)).toBe(false);
      const viewer = screen.getByTestId('asset-preview');
      const liveViewer = viewer.closest('[data-file-live-viewer]');
      expect(liveViewer?.parentElement?.contains(preview)).toBe(true);
      await waitFor(() => expect(viewer.closest('[inert]')).toBe(liveViewer));
      await waitFor(() =>
        expect(preview.querySelector('img')?.getAttribute('src')).toBe(versionDownload),
      );
    });

    test('on a local project keeps the slot empty, since local projects keep no file versions', () => {
      setViewportWidth(1400);
      docCtx = ASSET_DOC_CTX;
      render(
        <TooltipProvider>
          <EditorArea {...baseProps} agentsVisible />
        </TooltipProvider>,
      );

      expect(document.getElementById('doc-panel')?.dataset.maxSize).toBe('0px');
      expect(document.getElementById('doc-panel')?.textContent).toBe('');
      expect(document.querySelector('[data-doc-panel-toggle]')).toBeNull();
      expect(versionLists).toEqual([]);
    });

    async function renderOnCloudBrain(): Promise<HTMLElement> {
      const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
      setViewportWidth(1400);
      window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
      setBrowserBrainId(CLOUD_BRAIN_ID);
      render(
        <TooltipProvider>
          <EditorArea {...baseProps} agentsVisible />
        </TooltipProvider>,
      );
      const panel = document.getElementById('doc-panel');
      if (panel === null) throw new Error('the right-hand panel slot must mount');
      return panel;
    }

    test('on a cloud project keeps a page’s own panel for a page open in the editor', async () => {
      docCtx = { ...DOC_LIVE_CTX };
      const panel = await renderOnCloudBrain();

      expect(await within(panel).findByRole('tab', { name: 'Outline' })).toBeTruthy();
      expect(within(panel).getByRole('tab', { name: 'Timeline' })).toBeTruthy();
      expect(within(panel).queryByTestId('file-version-row')).toBeNull();
      expect(versionLists).toEqual([]);
    });

    test('on a local project keeps a page’s own panel for a page in a folder named __file__', async () => {
      docCtx = {
        ...DOC_LIVE_CTX,
        activePath: '__file__/notes',
        activeProvider: {
          configuration: { name: '__file__/notes' },
        } as unknown as HocuspocusProvider,
        activeTarget: { kind: 'doc', target: '__file__/notes', documentPath: '__file__/notes' },
      };
      setViewportWidth(1400);
      render(
        <TooltipProvider>
          <EditorArea {...baseProps} agentsVisible />
        </TooltipProvider>,
      );
      const panel = document.getElementById('doc-panel');
      if (panel === null) throw new Error('the right-hand panel slot must mount');

      expect(await within(panel).findByRole('tab', { name: 'Outline' })).toBeTruthy();
      expect(within(panel).queryByTestId('file-version-row')).toBeNull();
      expect(versionLists).toEqual([]);
    });
  });

  test('a view with no document pane pins the slot shut and ignores the toggle', async () => {
    setViewportWidth(1400);
    docCtx = LARGE_FILE_DOC_CTX;
    render(<EditorArea {...baseProps} agentsVisible />);
    innerSetLayoutCalls = [];
    innerLayout = { 'workspace-main': 75, 'doc-panel': 25 };

    act(() => emitLocalMenuAction('toggle-doc-panel'));
    await act(async () => {});

    expect(innerSetLayoutCalls).toHaveLength(0);
  });
});

describe('EditorArea agents panel region', () => {
  beforeEach(() => {
    cleanup();
    docCtx = EMPTY_DOC_CTX;
  });

  test('the agents panel mounts in the panels region, not the header', () => {
    render(
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        terminalBridge={{ terminal: {} } as never}
        agentsVisible
      />,
    );
    const header = document.querySelector('[data-editor-area-header]');
    const panels = document.querySelector('[data-editor-area-panels]');
    const agentMount = document.querySelector('[data-agents-panel-mount]');

    expect(header).toBeTruthy();
    expect(agentMount).toBeTruthy();
    expect(panels?.contains(agentMount)).toBe(true);
    expect(header?.contains(agentMount)).toBe(false);
  });
});

describe('EditorArea dock units', () => {
  const unitProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
    terminalBridge: {} as never,
  } as const;

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = DOC_LIVE_CTX;
    editorWorkspaceMounts = 0;
  });

  test('places a bottom terminal under the editor, with chat beside the column', () => {
    render(<EditorArea {...unitProps} terminalVisible agentsVisible />);

    expect(unitPx('editor', 'insetInlineStart')).toBe(0);
    expect(unitPx('terminal', 'insetInlineStart')).toBe(0);
    expect(unitPx('terminal', 'insetBlockStart')).toBeGreaterThan(unitPx('editor', 'height'));
    expect(unitPx('terminal', 'width')).toBe(unitPx('editor', 'width'));
    expect(unitPx('agents', 'insetInlineStart')).toBeGreaterThan(unitPx('editor', 'width'));
    expect(unitPx('agents', 'height')).toBe(WORKSPACE_HEIGHT_PX);
    expect(paneCard('terminal')?.getAttribute('data-placement')).toBe('bottom');
  });

  test('places a right terminal between the editor and chat', () => {
    const placements: SessionPlacements[] = [];
    render(
      <EditorArea
        {...unitProps}
        dockTree={RIGHT_TERMINAL_TREE}
        terminalVisible
        agentsVisible
        onSessionPlacements={(value) => placements.push(value)}
      />,
    );

    const editorEnd = unitPx('editor', 'insetInlineStart') + unitPx('editor', 'width');
    const terminalStart = unitPx('terminal', 'insetInlineStart');
    const terminalEnd = terminalStart + unitPx('terminal', 'width');
    expect(terminalStart).toBeGreaterThan(editorEnd);
    expect(unitPx('agents', 'insetInlineStart')).toBeGreaterThan(terminalEnd);
    expect(unitPx('terminal', 'height')).toBe(WORKSPACE_HEIGHT_PX);
    expect(paneCard('terminal')?.getAttribute('data-placement')).toBe('right');
    expect(placements.at(-1)?.terminal.container).toBe(terminalMount());
    expect(placements.at(-1)?.terminal.isShowing).toBe(true);
  });

  test('a right terminal and chat are their own cards in their own units, outside the editor card', () => {
    render(
      <TooltipProvider>
        <EditorArea {...unitProps} dockTree={RIGHT_TERMINAL_TREE} terminalVisible agentsVisible />
      </TooltipProvider>,
    );

    const editorCard = paneCard('editor');
    const terminalCard = paneCard('terminal');
    const chatCard = paneCard('agents');
    expect(terminalCard?.getAttribute('data-variant')).toBe('card');
    expect(chatCard?.getAttribute('data-variant')).toBe('card');
    expect(dockUnit('editor').contains(editorCard)).toBe(true);
    expect(dockUnit('terminal').contains(terminalCard)).toBe(true);
    expect(dockUnit('agents').contains(chatCard)).toBe(true);
    expect(terminalCard?.contains(terminalMount())).toBe(true);
    expect(chatCard?.contains(agentsMount())).toBe(true);
    expect(editorCard?.contains(terminalCard)).toBe(false);
    expect(editorCard?.contains(chatCard)).toBe(false);
  });

  test('without a terminal, as on the web, the terminal unit stays hidden and draws no card', () => {
    render(
      <TooltipProvider>
        <EditorArea {...unitProps} terminalBridge={undefined} agentsVisible terminalVisible />
      </TooltipProvider>,
    );

    expect(paneCard('terminal')).toBeNull();
    expect(terminalMount()).toBeNull();
    expect(dockUnit('terminal').hidden).toBe(true);
    expect(paneCard('agents')).not.toBeNull();
    expect(unitPx('agents', 'height')).toBe(WORKSPACE_HEIGHT_PX);
    expect(unitPx('editor', 'height')).toBe(WORKSPACE_HEIGHT_PX);
  });

  test('pane mounts are inert while their panes are off', () => {
    render(<EditorArea {...unitProps} />);

    expect(agentsMount()?.hasAttribute('inert')).toBe(true);
    expect(terminalMount()?.hasAttribute('inert')).toBe(true);
    expect(dockUnit('agents').hidden).toBe(true);
    expect(dockUnit('terminal').hidden).toBe(true);
  });

  test('pane mounts stay focusable while their panes are on', () => {
    render(<EditorArea {...unitProps} agentsVisible terminalVisible />);

    expect(agentsMount()?.hasAttribute('inert')).toBe(false);
    expect(terminalMount()?.hasAttribute('inert')).toBe(false);
    expect(dockUnit('agents').hasAttribute('inert')).toBe(false);
    expect(dockUnit('terminal').hasAttribute('inert')).toBe(false);
  });

  test('a pane reports that it is showing only while it is on', () => {
    const placements: SessionPlacements[] = [];
    const area = (agentsVisible: boolean, terminalVisible: boolean) => (
      <EditorArea
        {...unitProps}
        agentsVisible={agentsVisible}
        terminalVisible={terminalVisible}
        onSessionPlacements={(value) => placements.push(value)}
      />
    );
    const view = render(area(true, true));
    expect(placements.at(-1)?.agents.isShowing).toBe(true);
    expect(placements.at(-1)?.terminal.isShowing).toBe(true);

    view.rerender(area(false, true));
    expect(placements.at(-1)?.agents.isShowing).toBe(false);
    expect(placements.at(-1)?.agents.container).toBe(agentsMount());
    expect(placements.at(-1)?.terminal.isShowing).toBe(true);

    view.rerender(area(false, false));
    expect(placements.at(-1)?.terminal.isShowing).toBe(false);
    expect(placements.at(-1)?.terminal.container).toBe(terminalMount());

    view.rerender(area(true, true));
    expect(placements.at(-1)?.agents.isShowing).toBe(true);
    expect(placements.at(-1)?.terminal.isShowing).toBe(true);
  });

  test('moving or hiding the terminal, and showing or hiding chat, never remounts the open editor', () => {
    const { rerender } = render(
      <TooltipProvider>
        <EditorArea {...unitProps} terminalVisible agentsVisible={false} />
      </TooltipProvider>,
    );
    const tabs = screen.getByTestId('workspace-tabs');
    const editorRegion = document.querySelector('[data-editor-region]');
    const terminal = terminalMount();
    const chat = agentsMount();
    expect(editorWorkspaceMounts).toBe(1);

    const steps: Array<{
      terminalVisible: boolean;
      dockTree: DockNode;
      agentsVisible: boolean;
    }> = [
      { terminalVisible: true, dockTree: RIGHT_TERMINAL_TREE, agentsVisible: false },
      { terminalVisible: true, dockTree: RIGHT_TERMINAL_TREE, agentsVisible: true },
      { terminalVisible: false, dockTree: RIGHT_TERMINAL_TREE, agentsVisible: true },
      { terminalVisible: true, dockTree: DEFAULT_DOCK_TREE, agentsVisible: true },
      { terminalVisible: false, dockTree: DEFAULT_DOCK_TREE, agentsVisible: false },
      { terminalVisible: true, dockTree: DEFAULT_DOCK_TREE, agentsVisible: false },
    ];
    for (const step of steps) {
      rerender(
        <TooltipProvider>
          <EditorArea {...unitProps} {...step} />
        </TooltipProvider>,
      );
    }
    act(() => emitLocalMenuAction('toggle-doc-panel'));
    act(() => emitLocalMenuAction('toggle-doc-panel'));

    expect(editorWorkspaceMounts).toBe(1);
    expect(screen.getByTestId('workspace-tabs')).toBe(tabs);
    expect(document.querySelector('[data-editor-region]')).toBe(editorRegion);
    expect(terminalMount()).toBe(terminal);
    expect(agentsMount()).toBe(chat);
    expect(screen.getByRole('main').contains(tabs)).toBe(true);
  });
});

describe('EditorArea dock seams', () => {
  const seamProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
    terminalBridge: {} as never,
  } as const;

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = DOC_LIVE_CTX;
  });

  test('names each seam for the pane it resizes, next to the side panel separator', () => {
    render(<EditorArea {...seamProps} agentsVisible terminalVisible />);

    expect(
      screen
        .getByRole('separator', { name: 'Resize document panel' })
        .getAttribute('aria-controls'),
    ).toBe('doc-panel');
    expect(dockSeam('Resize Agents').getAttribute('aria-controls')).toBe(dockUnit('agents').id);
    expect(dockSeam('Resize Agents').getAttribute('aria-orientation')).toBe('vertical');
    expect(dockSeam('Resize Terminal').getAttribute('aria-controls')).toBe(dockUnit('terminal').id);
    expect(dockSeam('Resize Terminal').getAttribute('aria-orientation')).toBe('horizontal');
  });

  test('a pane that is off takes its seam with it', () => {
    render(<EditorArea {...seamProps} agentsVisible />);

    expect(dockSeam('Resize Agents')).toBeTruthy();
    expect(screen.queryByRole('separator', { name: 'Resize Terminal' })).toBeNull();
  });

  test('a seam reports the resized tree, and the panes follow it', () => {
    function DockHost() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return (
        <EditorArea
          {...seamProps}
          agentsVisible
          terminalVisible
          dockTree={tree}
          onDockTreeChange={(update) => {
            const next = update(tree);
            trees.push(next);
            setTree(next);
          }}
        />
      );
    }
    const trees: DockNode[] = [];
    render(<DockHost />);
    const agentsWidth = unitPx('agents', 'width');

    fireEvent.keyDown(dockSeam('Resize Agents'), { key: 'ArrowLeft' });

    expect(trees).toHaveLength(1);
    expect(unitPx('agents', 'width')).toBe(agentsWidth + 16);
  });

  test('a seam that resizes the editor re-pins the side panel at its pixel width without waiting for a frame', () => {
    Object.defineProperty(window, 'innerWidth', {
      value: 1400,
      configurable: true,
      writable: true,
    });
    mockEditorUnitPx = 1360;
    innerLayout = innerRowWithDoc(320, 1360);
    function DockHost() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <EditorArea {...seamProps} agentsVisible dockTree={tree} onDockTreeChange={setTree} />;
    }
    render(<DockHost />);
    innerSetLayoutCalls = [];

    mockEditorUnitPx = 1360 - 16;
    fireEvent.keyDown(dockSeam('Resize Agents'), { key: 'ArrowLeft' });

    expect(innerSetLayoutCalls.length).toBeGreaterThan(0);
    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
  });

  test('a seam drag marks the dock workspace and not the side panel row', () => {
    render(<EditorArea {...seamProps} agentsVisible />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = dockSeam('Resize Agents');

    fireEvent.pointerDown(seam, { pointerId: 3, button: 0, clientX: 900 });

    expect(workspace?.hasAttribute('data-dragging')).toBe(true);
    expect(screen.getByTestId('resizable-group-inner').hasAttribute('data-dragging')).toBe(false);
    fireEvent.pointerUp(seam, { pointerId: 3, clientX: 900 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
  });
});

describe('EditorArea terminal unit across view kinds', () => {
  const viewKinds = [
    { name: 'folder', ctx: FOLDER_DOC_CTX, content: 'folder-overview' },
    { name: 'large-file', ctx: LARGE_FILE_DOC_CTX, content: 'large-file-state' },
    { name: 'asset', ctx: ASSET_DOC_CTX, content: 'asset-preview' },
  ] as const;

  beforeEach(() => {
    cleanup();
  });

  test.each(viewKinds)(
    'places the terminal unit beside the $name view when a bridge is present',
    ({ ctx, content }) => {
      docCtx = ctx;
      render(
        <EditorArea
          editorMode="wysiwyg"
          onModeChange={() => {}}
          activeTab="timeline"
          onActiveTabChange={() => {}}
          terminalBridge={{} as never}
          terminalVisible
        />,
      );

      expect(dockUnit('editor').contains(screen.getByTestId(content))).toBe(true);
      expect(dockUnit('terminal').hidden).toBe(false);
      expect(dockUnit('terminal').contains(terminalMount())).toBe(true);
    },
  );

  test.each(viewKinds)(
    'renders the $name view with no terminal unit on the web host',
    ({ ctx, content }) => {
      docCtx = ctx;
      renderEditorArea();

      expect(dockUnit('editor').contains(screen.getByTestId(content))).toBe(true);
      expect(dockUnit('terminal').hidden).toBe(true);
      expect(terminalMount()).toBeNull();
    },
  );

  test('keeps the same terminal mount while the active view kind changes', () => {
    docCtx = FOLDER_DOC_CTX;
    const props = {
      editorMode: 'wysiwyg' as const,
      onModeChange: () => {},
      activeTab: 'timeline' as const,
      onActiveTabChange: () => {},
      terminalBridge: {} as never,
      terminalVisible: true,
    };
    const { rerender } = render(<EditorArea {...props} />);
    const mount = terminalMount();
    expect(mount).not.toBeNull();

    for (const { ctx, content } of [...viewKinds].reverse()) {
      docCtx = ctx;
      rerender(<EditorArea {...props} />);
      expect(dockUnit('editor').contains(screen.getByTestId(content))).toBe(true);
      expect(terminalMount()).toBe(mount);
    }
  });
});

describe('EditorArea hash-load skeleton renders inside the editor card (cold start)', () => {
  beforeEach(() => {
    cleanup();
    docCtx = DOC_COLD_CTX;
  });
  afterEach(() => {
    window.location.hash = '';
  });

  test('renders the load skeleton in the document area, with the panel rows and the side panel slot in place', () => {
    window.location.hash = '#/some-doc';
    render(
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        terminalBridge={{} as never}
        terminalVisible
      />,
    );

    const skeleton = screen.getByTestId('editor-skeleton');
    expect(skeleton.closest('[data-editor-workspace-column]')).not.toBeNull();
    expect(skeleton.closest('[data-slot="pane-card"][data-pane="editor"]')).not.toBeNull();
    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
    expect(document.getElementById('doc-panel')?.getAttribute('data-max-size')).toBe('600px');
  });

  test('keeps the file list drawn in the editor card while the skeleton shows', () => {
    window.location.hash = '#/some-doc';
    render(
      <FileListHostProvider enabled fileList={<nav data-testid="cold-load-file-list" />}>
        <EditorArea
          editorMode="wysiwyg"
          onModeChange={() => {}}
          activeTab="timeline"
          onActiveTabChange={() => {}}
        />
      </FileListHostProvider>,
    );

    expect(screen.getByTestId('editor-skeleton')).toBeTruthy();
    const card = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
    expect(card?.contains(screen.getByTestId('cold-load-file-list'))).toBe(true);
    expect(card?.contains(screen.getByTestId('editor-skeleton'))).toBe(true);
  });

  test('ignores a side panel toggle while the skeleton holds the slot, so no pin is written before the target is known', () => {
    localStorage.clear();
    window.location.hash = '#/some-folder';
    render(
      <EditorArea
        editorMode="wysiwyg"
        onModeChange={() => {}}
        activeTab="timeline"
        onActiveTabChange={() => {}}
      />,
    );
    expect(screen.getByTestId('editor-skeleton')).toBeTruthy();

    act(() => emitLocalMenuAction('toggle-doc-panel'));

    expect(localStorage.getItem('ok-sidebar-pins-v2')).toBeNull();
  });

  test('keeps the side panel slot the same panel when the document arrives, so its width restore is undisturbed', () => {
    window.location.hash = '#/docs/notes';
    const props = {
      editorMode: 'wysiwyg' as const,
      onModeChange: () => {},
      activeTab: 'timeline' as const,
      onActiveTabChange: () => {},
    };
    const { rerender } = render(<EditorArea {...props} />);
    const docPanel = document.getElementById('doc-panel');
    expect(docPanel?.getAttribute('data-max-size')).toBe('600px');

    act(() => {
      docCtx = DOC_LIVE_CTX;
    });
    rerender(<EditorArea {...props} />);

    expect(screen.queryByTestId('editor-skeleton')).toBeNull();
    expect(document.getElementById('doc-panel')).toBe(docPanel);
    expect(docPanel?.getAttribute('data-max-size')).toBe('600px');
    expect(renderedInnerPanelIds()).toEqual(['doc-panel']);
  });
});

describe('EditorArea document panel host ownership', () => {
  beforeEach(() => {
    cleanup();
    docCtx = DOC_LIVE_CTX;
  });

  test('releases the document panel host when the editor area unmounts', () => {
    const { unmount } = render(
      <PageListProvider>
        <EditorArea
          editorMode="wysiwyg"
          onModeChange={() => {}}
          activeTab="outline"
          onActiveTabChange={() => {}}
        />
      </PageListProvider>,
    );
    const panel = document.getElementById('doc-panel');
    const dock = panel?.firstElementChild;
    const host = dock?.firstElementChild;
    expect(panel).not.toBeNull();
    expect(host).not.toBeNull();
    expect(host?.parentElement).toBe(dock);

    unmount();

    expect(document.getElementById('doc-panel')).toBeNull();
    expect(host?.parentElement).toBeNull();
  });
});

describe('EditorArea terminal persists across a mid-session cold navigation', () => {
  beforeEach(() => {
    cleanup();
    window.location.hash = '';
    docCtx = FOLDER_LIVE_CTX;
  });
  afterEach(() => {
    window.location.hash = '';
  });

  test('keeps the terminal mount when a tab close/switch transiently nulls the provider', () => {
    const props = {
      editorMode: 'wysiwyg' as const,
      onModeChange: () => {},
      activeTab: 'timeline' as const,
      onActiveTabChange: () => {},
      terminalBridge: {} as never,
      terminalVisible: true,
    };
    const { rerender } = render(<EditorArea {...props} />);
    const mount = terminalMount();
    expect(mount).not.toBeNull();
    expect(dockUnit('editor').contains(screen.getByTestId('folder-overview'))).toBe(true);

    act(() => {
      docCtx = DOC_COLD_CTX;
      window.location.hash = '#/some-doc';
    });
    rerender(<EditorArea {...props} />);

    expect(dockUnit('editor').contains(screen.getByTestId('editor-skeleton'))).toBe(true);
    expect(terminalMount()).toBe(mount);
    expect(dockUnit('terminal').hidden).toBe(false);
  });

  test('web host keeps chat on screen through a mid-session cold nav, with the skeleton in the document area', () => {
    const webProps = {
      editorMode: 'wysiwyg' as const,
      onModeChange: () => {},
      activeTab: 'timeline' as const,
      onActiveTabChange: () => {},
      agentsVisible: true,
    };
    const { rerender } = render(<EditorArea {...webProps} />);
    const agentsMount = document.querySelector('[data-agents-panel-mount]');
    expect(agentsMount).not.toBeNull();
    act(() => {
      docCtx = DOC_COLD_CTX;
      window.location.hash = '#/some-doc';
    });
    rerender(<EditorArea {...webProps} />);

    const skeleton = screen.getByTestId('editor-skeleton');
    expect(skeleton.closest('[data-editor-workspace-column]')).not.toBeNull();
    expect(document.querySelector('[data-agents-panel-mount]')).toBe(agentsMount);
  });
});

describe('EditorArea doc-panel tab requests', () => {
  function TabHost({
    initialTab,
    onActiveTabChange,
  }: {
    initialTab: PanelTab;
    onActiveTabChange?: (tab: PanelTab) => void;
  }) {
    const [tab, setTab] = useState<PanelTab>(initialTab);
    return (
      <PageListProvider>
        <TooltipProvider>
          <EditorArea
            editorMode="wysiwyg"
            onModeChange={() => {}}
            activeTab={tab}
            onActiveTabChange={(nextTab) => {
              onActiveTabChange?.(nextTab);
              setTab(nextTab);
            }}
          />
        </TooltipProvider>
      </PageListProvider>
    );
  }

  function mountTabHost(initialTab: PanelTab, onActiveTabChange?: (tab: PanelTab) => void) {
    const resizeObserver = installResizeObserver();
    const view = render(<TabHost initialTab={initialTab} onActiveTabChange={onActiveTabChange} />);
    const card = document.querySelector<HTMLElement>('[data-slot="pane-card"][data-pane="editor"]');
    const inner = document.querySelector<HTMLElement>('[data-editor-inner-panels]');
    if (card == null || inner == null) throw new Error('the editor card or inner row is absent');
    for (const element of [card, inner]) {
      Object.defineProperty(element, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ width: innerRowPx(), height: 0, top: 0, left: 0 }),
      });
    }
    resizeObserver.fire('[data-slot="pane-card"][data-pane="editor"]');
    resizeObserver.fire('[data-editor-inner-panels]');
    return { view, resizeObserver };
  }

  const infoWidthPx = () => document.getElementById('doc-panel')?.getBoundingClientRect().width;
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    localStorage.setItem(
      SIDEBAR_PINS_KEY,
      JSON.stringify({ right: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' } }),
    );
    docCtx = { ...DOC_LIVE_CTX };
    innerLayout = { ...INNER_LAYOUT_DOC_CLOSED };
    mockEditorUnitPx = 1360;
    Object.defineProperty(window, 'innerWidth', {
      value: 1400,
      configurable: true,
      writable: true,
    });
    panelIsCollapsed = true;
    deliverDocPanelResizeAfterLayout = true;
  });

  test('re-rendering does not stack the subscription, and unmounting drops it', () => {
    const onActiveTabChange = vi.fn();
    const { view, resizeObserver } = mountTabHost('timeline', onActiveTabChange);
    try {
      for (let i = 0; i < 3; i += 1) {
        view.rerender(<TabHost initialTab="timeline" onActiveTabChange={onActiveTabChange} />);
      }

      act(() => requestDocPanelTab('outline'));
      expect(onActiveTabChange).toHaveBeenCalledTimes(1);
      expect(onActiveTabChange).toHaveBeenCalledWith('outline');
      expect(infoWidthPx()).toBeCloseTo(320, 0);

      view.unmount();
      act(() => requestDocPanelTab('outline'));
      expect(onActiveTabChange).toHaveBeenCalledTimes(1);
    } finally {
      resizeObserver.restore();
    }
  });
});

type Observation = {
  callback: ResizeObserverCallback;
  observer: ResizeObserver;
  target: Element;
};
const installResizeObserver = () => {
  const original = globalThis.ResizeObserver;
  const observations = new Set<Observation>();
  class TestResizeObserver implements ResizeObserver {
    readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      observations.add({ callback: this.callback, observer: this, target });
    }
    unobserve(target: Element) {
      for (const observation of observations) {
        if (observation.observer === this && observation.target === target) {
          observations.delete(observation);
        }
      }
    }
    disconnect() {
      for (const observation of observations) {
        if (observation.observer === this) observations.delete(observation);
      }
    }
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: TestResizeObserver,
    configurable: true,
    writable: true,
  });
  return {
    fire: (selector: string) => {
      const target = document.querySelector(selector);
      const matching = [...observations].filter((entry) => entry.target === target);
      if (matching.length === 0) throw new Error(`${selector} is not observed`);
      act(() => {
        for (const observation of matching) observation.callback([], observation.observer);
      });
    },
    restore: () => {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        value: original,
        configurable: true,
        writable: true,
      });
    },
  };
};

describe('EditorArea editor card rows', () => {
  const rowProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
    terminalBridge: {} as never,
  } as const;
  const setViewportWidth = (px: number) => {
    Object.defineProperty(window, 'innerWidth', { value: px, configurable: true, writable: true });
  };
  const docHandle = () => {
    const handle = document.getElementById('doc-panel')?.previousElementSibling;
    if (!(handle instanceof HTMLElement)) throw new Error('doc-panel resize handle not found');
    return handle;
  };

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = EMPTY_DOC_CTX;
    panelIsCollapsed = false;
    mockEditorUnitPx = 1360;
  });

  test('a project window puts the tab row, the workspace and the side panel inside one editor card', () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    render(
      <EditorArea {...rowProps} agentsVisible terminalVisible dockTree={RIGHT_TERMINAL_TREE} />,
    );

    const card = paneCard('editor');
    const inner = screen.getByTestId('resizable-group-inner');
    const header = document.querySelector('[data-editor-area-header]');
    const column = document.querySelector('[data-editor-workspace-column]');
    const docPanel = document.getElementById('doc-panel');
    if (card == null || header == null || column == null || docPanel == null) {
      throw new Error('editor card structure is incomplete');
    }

    expect(card.getAttribute('data-variant')).toBe('card');
    expect(card.parentElement).toBe(dockUnit('editor'));
    expect(card.contains(inner)).toBe(true);
    expect(inner.contains(docPanel)).toBe(true);
    expect(inner.contains(column)).toBe(true);
    expect(column.firstElementChild).toBe(header);
    expect(header.contains(screen.getByTestId('workspace-tabs'))).toBe(true);
    expect(docPanel.contains(header)).toBe(false);
    expect(card.contains(terminalMount())).toBe(false);
    expect(card.contains(agentsMount())).toBe(false);
    expect(document.querySelector('[data-editor-inner-panels]')?.firstElementChild).toBe(inner);
  });

  test('a single-file window renders the normal editor card', () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        config: { singleFile: true },
        editor: { notifyViewMenuStateChanged: () => {} },
      },
    });
    try {
      render(
        <SingleFileModeProvider>
          <EditorArea {...rowProps} />
        </SingleFileModeProvider>,
      );
      const card = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
      expect(card?.getAttribute('data-variant')).toBe('card');
    } finally {
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test('a side panel drag marks only the side panel row', () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    render(<EditorArea {...rowProps} agentsVisible />);
    const inner = screen.getByTestId('resizable-group-inner');
    const workspace = document.querySelector('[data-dock-workspace]');

    act(() => {
      fireEvent.pointerDown(docHandle(), { pointerId: 1 });
    });
    expect(inner.getAttribute('data-dragging')).toBe('true');
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    act(() => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    expect(inner.hasAttribute('data-dragging')).toBe(false);
  });

  function FileListShell({ children }: { children: ReactNode }) {
    return (
      <FileListHostProvider enabled fileList={<nav data-testid="card-file-list" />}>
        {children}
      </FileListHostProvider>
    );
  }
  const measureFileListSlot = () => {
    const slot = document.querySelector<HTMLElement>('[data-editor-file-list-slot]');
    if (slot == null) throw new Error('the editor card has no file list slot');
    Object.defineProperty(slot, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        width: mockFileListPx,
        height: 0,
        top: 0,
        left: 0,
        right: mockFileListPx,
        bottom: 0,
        x: 0,
        y: 0,
      }),
    });
    return slot;
  };

  test('draws the file list in the editor card slot, ahead of the content column', () => {
    docCtx = DOC_LIVE_CTX;
    render(
      <FileListShell>
        <EditorArea {...rowProps} agentsVisible={false} terminalVisible={false} />
      </FileListShell>,
    );

    const card = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
    const slot = measureFileListSlot();
    const content = card?.querySelector('[data-files-inset]');
    expect(slot.parentElement).toBe(card);
    expect(slot.contains(screen.getByTestId('card-file-list'))).toBe(true);
    expect(content?.parentElement).toBe(card);
    expect(
      slot.compareDocumentPosition(content as Element) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(content?.contains(screen.getByTestId('resizable-group-inner'))).toBe(true);
  });

  test('a side-panel drag the library starts beside the divider takes the drag lock, marks the inner row, and re-pins on release', async () => {
    const resizeObserver = installResizeObserver();
    try {
      setViewportWidth(1400);
      docCtx = DOC_LIVE_CTX;
      innerLayout = innerRowWithDoc(320, 1360);
      render(<EditorArea {...rowProps} agentsVisible />);
      await act(async () => {});
      const innerRow = screen.getByTestId('resizable-group-inner');
      expect(innerRow.getAttribute('data-dragging')).toBeNull();

      docHandle().setAttribute('data-separator', 'active');
      innerLayout = innerRowWithDoc(360, 1360);
      act(() => {
        innerOnLayoutChange?.(innerLayout);
      });
      expect(innerRow.getAttribute('data-dragging')).toBe('true');

      innerSetLayoutCalls = [];
      mockEditorUnitPx = 1000;
      resizeObserver.fire('[data-editor-inner-panels]');
      await flushFrame();
      expect(innerSetLayoutCalls).toHaveLength(0);

      docHandle().removeAttribute('data-separator');
      act(() => {
        fireEvent.pointerUp(window, { pointerId: 7 });
      });
      expect(innerRow.getAttribute('data-dragging')).toBeNull();
      expect(innerSetLayoutCalls.length).toBeGreaterThan(0);
    } finally {
      resizeObserver.restore();
    }
  });

  test('every side-panel drag end re-pins the side panel width', async () => {
    setViewportWidth(1400);
    docCtx = DOC_LIVE_CTX;
    innerLayout = innerRowWithDoc(320, 1360);
    render(<EditorArea {...rowProps} agentsVisible />);
    await act(async () => {});
    innerLayout = innerRowWithDoc(300, 1360);
    innerSetLayoutCalls = [];

    act(() => {
      fireEvent.pointerDown(docHandle(), { pointerId: 1 });
    });
    expect(innerSetLayoutCalls).toHaveLength(0);
    act(() => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });

    expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
  });

  test('the inner row observer re-pins the side panel width on its own', async () => {
    const resizeObserver = installResizeObserver();
    try {
      setViewportWidth(2000);
      mockPanelPx = 320;
      docCtx = DOC_LIVE_CTX;
      innerLayout = innerRowWithDoc(320, 1360);
      render(<EditorArea {...rowProps} agentsVisible />);
      await act(async () => {});
      innerSetLayoutCalls = [];

      mockEditorUnitPx = 1000;
      resizeObserver.fire('[data-editor-inner-panels]');
      await flushFrame();

      expect(lastInnerWritePx('doc-panel')).toBeCloseTo(320, 3);
    } finally {
      resizeObserver.restore();
    }
  });

  test('the inner row observer stays off inside an embedded host', async () => {
    const resizeObserver = installResizeObserver();
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: `${originalUserAgent} Claude/1.0`,
    });
    try {
      setViewportWidth(1400);
      docCtx = DOC_LIVE_CTX;
      render(<EditorArea {...rowProps} agentsVisible />);
      innerSetLayoutCalls = [];
      mockEditorUnitPx = 1000;
      resizeObserver.fire('[data-editor-inner-panels]');
      await flushFrame();
      expect(innerSetLayoutCalls).toHaveLength(0);
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
      resizeObserver.restore();
    }
  });
});

describe('EditorArea terminal and chat cards', () => {
  const cardProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
  } as const;
  const setViewportWidth = (px: number) => {
    Object.defineProperty(window, 'innerWidth', { value: px, configurable: true, writable: true });
  };
  const cardOf = paneCard;

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = DOC_LIVE_CTX;
    panelIsCollapsed = false;
    mockEditorUnitPx = 1360;
    editorWorkspaceMounts = 0;
    setViewportWidth(1400);
  });

  test('main wraps the document column; the file list, chat and the side panel sit outside it as their own landmarks', () => {
    render(
      <TooltipProvider>
        <FileListHostProvider enabled fileList={<nav data-testid="landmark-file-list" />}>
          <EditorArea {...cardProps} agentsVisible />
        </FileListHostProvider>
      </TooltipProvider>,
    );

    const main = screen.getByRole('main');
    expect(main.hasAttribute('data-editor-workspace-column')).toBe(true);
    expect(main.contains(screen.getByTestId('workspace-tabs'))).toBe(true);
    expect(main.contains(screen.getByTestId('landmark-file-list'))).toBe(false);
    expect(cardOf('editor')?.contains(screen.getByTestId('landmark-file-list'))).toBe(true);
    const sidePanel = screen.getByRole('region', { name: 'Document panel' });
    expect(sidePanel.id).toBe('doc-panel');
    expect(main.contains(sidePanel)).toBe(false);
    const chat = screen.getByRole('region', { name: 'Agent panel' });
    expect(chat.hasAttribute('data-agents-panel-mount')).toBe(true);
    expect(main.contains(chat)).toBe(false);
    expect(main.contains(document.querySelector('[data-terminal-panel-mount]'))).toBe(false);
    expect(cardOf('editor')?.querySelector('[data-files-inset]')?.contains(main)).toBe(true);
  });

  test('the side panel toggle is one button at the end of the tab bar, only for an open document', () => {
    const { rerender } = render(
      <TooltipProvider>
        <EditorArea {...cardProps} />
      </TooltipProvider>,
    );

    const toggles = document.querySelectorAll('[data-doc-panel-toggle]');
    expect(toggles).toHaveLength(1);
    const header = document.querySelector('[data-editor-area-header]');
    expect(header?.contains(toggles[0] ?? null)).toBe(true);
    expect(toggles[0]?.getAttribute('aria-controls')).toBe('doc-panel');
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(
      screen.getByTestId('workspace-tabs').compareDocumentPosition(toggles[0] as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(toggles[0] as Element);
    act(() => {
      panelOnResizeById.get('doc-panel')?.({ asPercentage: 0, inPixels: 0 });
    });
    expect(document.querySelector('[data-doc-panel-toggle]')?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    act(() => {
      docCtx = FOLDER_DOC_CTX;
    });
    rerender(
      <TooltipProvider>
        <EditorArea {...cardProps} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-doc-panel-toggle]')).toBeNull();
  });

  test('the side panel toggle leaves the tab bar while the open document has a sync conflict', () => {
    const { rerender } = render(
      <TooltipProvider>
        <EditorArea {...cardProps} />
      </TooltipProvider>,
    );
    expect(document.querySelectorAll('[data-doc-panel-toggle]')).toHaveLength(1);

    conflictedPath = 'docs/notes';
    rerender(
      <TooltipProvider>
        <EditorArea {...cardProps} />
      </TooltipProvider>,
    );

    const header = document.querySelector('[data-editor-area-header]');
    expect(header?.contains(screen.getByTestId('workspace-tabs'))).toBe(true);
    expect(document.querySelector('[data-doc-panel-toggle]')).toBeNull();
  });

  test('a single-file window renders every normal card', () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        config: { singleFile: true, projectPath: '/projects/single-file' },
        editor: { notifyViewMenuStateChanged: () => {} },
      },
    });
    try {
      render(
        <PageListProvider>
          <SingleFileModeProvider>
            <EditorArea
              {...cardProps}
              terminalBridge={{} as never}
              terminalVisible
              dockTree={RIGHT_TERMINAL_TREE}
              agentsVisible
            />
          </SingleFileModeProvider>
        </PageListProvider>,
      );
      expect(cardOf('editor')?.getAttribute('data-variant')).toBe('card');
      expect(cardOf('terminal')?.getAttribute('data-variant')).toBe('card');
      expect(cardOf('agents')?.getAttribute('data-variant')).toBe('card');
      expect(screen.getByRole('main').contains(screen.getByTestId('workspace-tabs'))).toBe(true);
    } finally {
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test('inside an embedded host the cards render as in a project window while the host rules hold', () => {
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: `${originalUserAgent} Cursor/1.0`,
    });
    try {
      render(
        <TooltipProvider>
          <EditorArea {...cardProps} agentsVisible={false} />
        </TooltipProvider>,
      );
      expect(cardOf('editor')?.getAttribute('data-variant')).toBe('card');
      expect(cardOf('agents')?.getAttribute('data-variant')).toBe('card');
      expect(screen.queryByTestId('bottom-composer')).toBeNull();
      expect(document.getElementById('doc-panel')?.hasAttribute('inert')).toBe(true);
      expect(document.querySelector('[data-doc-panel-toggle]')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
    }
    cleanup();
    render(
      <TooltipProvider>
        <EditorArea {...cardProps} agentsVisible={false} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('bottom-composer')).toBeTruthy();
  });
});

describe('EditorArea with the editor hidden', () => {
  const hiddenProps = {
    editorMode: 'wysiwyg',
    onModeChange: () => {},
    activeTab: 'timeline',
    onActiveTabChange: () => {},
    terminalBridge: {} as never,
  } as const;
  const settle = () => act(async () => {});
  const _unitStyles = () =>
    (['editor', 'agents', 'terminal'] as const).map((pane) => dockUnit(pane).getAttribute('style'));
  const _rowShare = (tree: DockNode, pane: PaneId) => {
    if (!('items' in tree)) throw new Error('expected a row of panes');
    const item = tree.items.find(({ node }) => 'pane' in node && node.pane === pane);
    if (item === undefined) throw new Error(`${pane} is not in the row`);
    return item.size;
  };

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    docCtx = DOC_LIVE_CTX;
    panelIsCollapsed = false;
    mockEditorUnitPx = 1360;
    Object.defineProperty(window, 'innerWidth', {
      value: 1400,
      configurable: true,
      writable: true,
    });
  });

  test('chat alone fills the workspace while the editor keeps its last size out of reach', async () => {
    const view = render(<EditorArea {...hiddenProps} agentsVisible />);
    await settle();
    const editorWidth = unitPx('editor', 'width');

    view.rerender(<EditorArea {...hiddenProps} agentsVisible editorVisible={false} />);
    await settle();

    expect(unitPx('agents', 'insetInlineStart')).toBe(0);
    expect(unitPx('agents', 'width')).toBe(WORKSPACE_WIDTH_PX);
    expect(dockUnit('editor').hasAttribute('data-dock-unit-off')).toBe(true);
    expect(unitPx('editor', 'width')).toBe(editorWidth);
    expect(document.querySelectorAll('[data-dock-seam]')).toHaveLength(0);
  });

  test('hiding keeps the same editor card, workspace and file list mounted, at their size and out of reach', async () => {
    const view = render(
      <FileListHostProvider enabled>
        <EditorArea {...hiddenProps} agentsVisible />
      </FileListHostProvider>,
    );
    await settle();
    const card = paneCard('editor');
    const fileListSlot = document.querySelector('[data-editor-file-list-slot]');
    const tabsTarget = document.querySelector('[data-editor-area-header]');
    const width = unitPx('editor', 'width');
    const height = unitPx('editor', 'height');
    const workspaceMountsBefore = editorWorkspaceMounts;

    view.rerender(
      <FileListHostProvider enabled>
        <EditorArea {...hiddenProps} agentsVisible editorVisible={false} />
      </FileListHostProvider>,
    );
    await settle();

    expect(paneCard('editor')).toBe(card);
    expect(document.querySelector('[data-editor-file-list-slot]')).toBe(fileListSlot);
    expect(document.querySelector('[data-editor-area-header]')).toBe(tabsTarget);
    expect(editorWorkspaceMounts).toBe(workspaceMountsBefore);
    expect(card?.hasAttribute('inert')).toBe(true);
    expect(dockUnit('editor').hasAttribute('inert')).toBe(true);
    expect(dockUnit('editor').classList.contains('invisible')).toBe(true);
    expect(unitPx('editor', 'width')).toBe(width);
    expect(unitPx('editor', 'height')).toBe(height);

    view.rerender(
      <FileListHostProvider enabled>
        <EditorArea {...hiddenProps} agentsVisible />
      </FileListHostProvider>,
    );
    await settle();

    expect(paneCard('editor')).toBe(card);
    expect(editorWorkspaceMounts).toBe(workspaceMountsBefore);
    expect(card?.hasAttribute('inert')).toBe(false);
    expect(dockUnit('editor').hasAttribute('inert')).toBe(false);
    expect(dockUnit('editor').classList.contains('invisible')).toBe(false);
  });

  test('hiding the editor while focus is inside it moves focus to the header Editor button', async () => {
    const editorButton = document.createElement('button');
    editorButton.setAttribute('data-header-pane-button', 'editor');
    document.body.append(editorButton);
    const view = render(<EditorArea {...hiddenProps} agentsVisible />);
    const region = document.querySelector<HTMLElement>('[data-editor-region]');
    region?.focus();
    expect(document.activeElement).toBe(region);

    view.rerender(<EditorArea {...hiddenProps} agentsVisible editorVisible={false} />);
    await settle();

    expect(document.activeElement).toBe(editorButton);
    editorButton.remove();
  });

  test('showing the editor from the header Editor button moves focus into the editor', async () => {
    const editorButton = document.createElement('button');
    editorButton.setAttribute('data-header-pane-button', 'editor');
    document.body.append(editorButton);
    const view = render(<EditorArea {...hiddenProps} agentsVisible editorVisible={false} />);
    await settle();
    editorButton.focus();

    view.rerender(<EditorArea {...hiddenProps} agentsVisible />);
    await settle();

    expect(document.activeElement).toBe(document.querySelector('[data-editor-region]'));
    editorButton.remove();
  });

  test('showing the editor while focus is in another pane leaves it there', async () => {
    const composer = document.createElement('textarea');
    document.body.append(composer);
    const view = render(<EditorArea {...hiddenProps} agentsVisible editorVisible={false} />);
    await settle();
    composer.focus();

    view.rerender(<EditorArea {...hiddenProps} agentsVisible />);
    await settle();

    expect(document.activeElement).toBe(composer);
    composer.remove();
  });
});

describe('the document panel side', () => {
  const settle = () => act(async () => {});

  function docPanelFollowsColumn(): boolean {
    const column = document.querySelector('[data-editor-workspace-column]');
    const docPanel = document.querySelector('#doc-panel');
    if (column === null || docPanel === null)
      throw new Error('the editor column or doc panel is absent');
    return (column.compareDocumentPosition(docPanel) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  beforeEach(() => {
    cleanup();
    localStorage.clear();
  });

  test('a swap puts the document panel before the editor column in a window with a file sidebar, and a window without one keeps it after', async () => {
    swapEditorSidebars();
    try {
      const view = render(
        <FileListHostProvider enabled>
          <EditorArea
            editorMode="wysiwyg"
            onModeChange={() => {}}
            activeTab="timeline"
            onActiveTabChange={() => {}}
          />
        </FileListHostProvider>,
      );
      await settle();
      expect(docPanelFollowsColumn()).toBe(false);
      view.unmount();

      renderEditorArea();
      await settle();
      expect(docPanelFollowsColumn()).toBe(true);
    } finally {
      swapEditorSidebars();
    }
  });
});
