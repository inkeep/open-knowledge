import { cleanup, screen, within } from '@testing-library/react';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { assetTabId, folderTabId, skillFileTabId } from '@/editor/editor-tabs';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let activePath: string | null = 'docs/team/spec.mdx';
let activeTabId: string | null = 'docs/team/spec.mdx';
let activeNewTabId: string | null = null;
let activeTarget: unknown = null;
let isNewTabActive = false;
let openTabs: string[] = [];
let visibleTabIds: string[] = [];
let newTabIds: string[] = [];
let pinnedTabIds: string[] = [];
let previewTabId: string | null = null;
let pageMeta: Map<string, { docExt?: string }> = new Map();
let conflictedDocs: Set<string> = new Set();
let focusedPaneId = 'pane-a';
let skillsState: unknown = { status: 'idle' };
let renderRealTabTargetMenuItems = false;

const activateTab = vi.fn(() => {});
const activateNewTab = vi.fn(() => {});
const closeNewTab = vi.fn(() => {});
const closeTab = vi.fn(() => {});
const closeTabs = vi.fn(() => {});
const openNewTab = vi.fn(() => {});
const pinTab = vi.fn(() => {});
const promoteTab = vi.fn(() => {});
const reopenClosedTab = vi.fn(() => {});
const reorderTabs = vi.fn(() => {});
const unpinTab = vi.fn(() => {});
const moveTabToNewPane = vi.fn(() => 'pane-new' as string | null);
const requestSkillDelete = vi.fn(() => {});
const requestSkillFileRename = vi.fn(() => {});
const scheduleClipboardWrite = vi.fn(() => Promise.resolve());

type DndContextProps = {
  accessibility?: { container?: HTMLElement };
  children?: ReactNode;
  onDragEnd?: (event: { active: { id: string }; over: { id: string } | null }) => void;
  sensors?: unknown;
};

const pointerSensorToken = { name: 'PointerSensor' };
const keyboardSensorToken = { name: 'KeyboardSensor' };
const closestCenterToken = { name: 'closestCenter' };
const horizontalListSortingStrategyToken = { name: 'horizontalListSortingStrategy' };
const sortableKeyboardCoordinatesToken = { name: 'sortableKeyboardCoordinates' };
const dndContextProps: DndContextProps[] = [];
const sensorCalls: Array<{ sensor: unknown; options: unknown }> = [];
const sortableContextProps: Array<{ items: string[]; strategy: unknown }> = [];
const sortableOptions: Array<{
  animateLayoutChanges?: () => boolean;
  data?: unknown;
  disabled?: boolean;
  id: string;
  transition?: unknown;
}> = [];
let activeDrag: { id: string } | null = null;

import { pageListDouble } from '@/components/page-list-double.test-helper';

vi.doMock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    closestCenter: closestCenterToken,
    DndContext: (props: DndContextProps) => {
      dndContextProps.push(props);
      return <div data-testid="dnd-context">{props.children}</div>;
    },
    KeyboardCode: {
      Down: 'ArrowDown',
      End: 'End',
      Enter: 'Enter',
      Esc: 'Escape',
      Home: 'Home',
      Left: 'ArrowLeft',
      Right: 'ArrowRight',
      Space: 'Space',
      Up: 'ArrowUp',
    },
    KeyboardSensor: keyboardSensorToken,
    PointerSensor: pointerSensorToken,
    useDndContext: () => ({ active: activeDrag }),
    useSensor: (sensor: unknown, options: unknown) => {
      sensorCalls.push({ sensor, options });
      return { sensor, options };
    },
    useSensors: (...sensors: unknown[]) => sensors,
  };
});

vi.doMock('@dnd-kit/sortable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/sortable')>();
  return {
    ...actual,
    arrayMove: <T,>(items: T[], from: number, to: number) => {
      const next = [...items];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    },
    horizontalListSortingStrategy: horizontalListSortingStrategyToken,
    sortableKeyboardCoordinates: sortableKeyboardCoordinatesToken,
    SortableContext: ({
      children,
      items,
      strategy,
    }: {
      children?: ReactNode;
      items: string[];
      strategy: unknown;
    }) => {
      sortableContextProps.push({ items: [...items], strategy });
      return <div data-testid="sortable-context">{children}</div>;
    },
    useSortable: (options: {
      animateLayoutChanges?: () => boolean;
      data?: unknown;
      id: string;
      transition?: unknown;
    }) => {
      const { id } = options;
      sortableOptions.push(options);
      return {
        attributes: {
          role: 'button',
          'aria-roledescription': 'sortable',
          'data-sortable-id': id,
        },
        isDragging: false,
        listeners: {},
        rect: { current: { width: 120 } },
        setNodeRef: () => {},
        transform: null,
        transition: 'transform 200ms ease',
      };
    },
  };
});

vi.doMock('@dnd-kit/utilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/utilities')>();
  return {
    ...actual,
    CSS: {
      ...actual.CSS,
      Transform: {
        ...actual.CSS.Transform,
        toString: () => undefined,
      },
    },
  };
});

vi.doMock('@/components/ui/base-context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-context-menu')>();
  return {
    ...actual,
    ContextMenu: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createPortal(
        <div className={className} role="menu">
          {children}
        </div>,
        document.body,
      ),
    ContextMenuGroup: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuItem: ({
      children,
      disabled,
      onClick,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      [key: string]: unknown;
    }) => (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          if (!disabled) onClick?.();
        }}
        {...props}
      >
        {children}
      </button>
    ),
    ContextMenuSeparator: () => <hr data-testid="context-menu-separator" />,
    ContextMenuSub: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubTrigger: ({
      children,
      disabled,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      [key: string]: unknown;
    }) => (
      <button type="button" role="menuitem" disabled={disabled} {...props}>
        {children}
      </button>
    ),
    ContextMenuTrigger: ({ children, render }: { children?: ReactNode; render?: ReactElement }) => (
      <>{render ?? children}</>
    ),
  };
});

vi.doMock('@/components/EditorTabTargetMenuItems', async () => {
  const actual = await vi.importActual<typeof import('./EditorTabTargetMenuItems')>(
    '@/components/EditorTabTargetMenuItems',
  );
  return {
    ...actual,
    EditorTabTargetMenuItems: (props: ComponentProps<typeof actual.EditorTabTargetMenuItems>) =>
      renderRealTabTargetMenuItems ? <actual.EditorTabTargetMenuItems {...props} /> : null,
  };
});

vi.doMock('@/components/FileTargetRenameDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileTargetRenameDialog')>();
  return {
    ...actual,
    FileTargetRenameDialog: ({ currentName }: { currentName: string }) => (
      <div data-testid="file-target-rename-dialog">{currentName}</div>
    ),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/workspace', pathSeparator: '/' }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: vi.fn() }),
  };
});

vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});

vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentEmptySpaceSubmenu')>();
  return {
    ...actual,
    OpenInAgentEmptySpaceSubmenu: () => null,
  };
});

vi.doMock('@/lib/share/clipboard-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/share/clipboard-adapter')>();
  return {
    ...actual,
    scheduleClipboardWrite,
  };
});

vi.doMock('@/lib/file-menu-target-resolvers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-menu-target-resolvers')>();
  return {
    ...actual,
    buildSendToAiInputForActiveTarget: () => null,
    resolveActiveTargetRelativePath: (target: {
      kind: string;
      documentPath?: string;
      folderPath?: string;
    }) => (target.kind === 'folder' ? (target.folderPath ?? '') : (target.documentPath ?? '')),
  };
});

vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    SkillFileContextMenuItems: ({
      actions,
      filePath,
      menuKind,
      skill,
    }: {
      actions: { requestFileRename: (skill: unknown, filePath: string) => void };
      filePath: string;
      menuKind?: string;
      skill: { name: string };
    }) => (
      <button
        type="button"
        role="menuitem"
        data-menu-kind={menuKind}
        onClick={() => actions.requestFileRename(skill, filePath)}
      >
        Rename skill file {filePath}
      </button>
    ),
    SkillContextMenuItems: ({
      actions,
      menuKind,
      skill,
    }: {
      actions: { requestDelete: (skill: unknown) => void };
      menuKind?: string;
      skill: { name: string };
    }) => (
      <button
        type="button"
        role="menuitem"
        data-menu-kind={menuKind}
        onClick={() => actions.requestDelete(skill)}
      >
        Delete skill {skill.name}
      </button>
    ),
    useSkillActions: () => ({
      dialogs: <div data-testid="skill-action-dialogs" />,
      requestDelete: requestSkillDelete,
      requestFileRename: requestSkillFileRename,
    }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    isBlobRunnerNewTabId: () => false,
    useDocumentContext: () => ({
      activePath,
      activeNewTabId,
      activeTabId,
      activeTarget,
      activateNewTab,
      activateTab,
      closeNewTab,
      closeTab,
      closeTabs,
      isNewTabActive,
      newTabIds,
      openNewTab,
      openTabs,
      pinTab,
      pinnedTabIds,
      reopenClosedTab,
      reorderTabs,
      unpinTab,
      visibleTabIds,
      visibleTabIdsByPane: new Map([['pane-a', visibleTabIds]]),
      focusedPaneId,
      panes: [
        {
          id: 'pane-a',
          openTabs,
          pinnedTabIds,
          previewTabId,
          activeTabId,
          newTabIds,
          activeNewTabId,
          activeTarget:
            activeTarget ??
            (activePath ? { kind: 'doc', target: activePath, documentPath: activePath } : null),
          size: 100,
        },
      ],
      activateTabInPane: (_paneId: string, tabId: string) => activateTab(tabId),
      activateNewTabInPane: (_paneId: string, tabId: string) => activateNewTab(tabId),
      closeNewTabInPane: (_paneId: string, tabId: string) => closeNewTab(tabId),
      closeTabInPane: (_paneId: string, tabId: string) => closeTab(tabId),
      closeTabsInPane: (_paneId: string, tabIds: readonly string[]) => closeTabs(tabIds),
      moveTabToNewPane,
      openNewTabInPane: () => openNewTab(),
      pinTabInPane: (_paneId: string, tabId: string) => pinTab(tabId),
      promoteTabInPane: (_paneId: string, tabId: string) => promoteTab(tabId),
      unpinTabInPane: (_paneId: string, tabId: string) => unpinTab(tabId),
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        pageMeta,
        pages: new Set(pageMeta.keys()),
        pageExtensions: new Map(
          Array.from(pageMeta, ([documentPath, meta]) => [documentPath, meta.docExt ?? '.md']),
        ),
      }),
  };
});

vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useDocConflict: (documentPath: string | null) => {
      return documentPath !== null && conflictedDocs.has(documentPath)
        ? {
            file: `${documentPath}.md`,
            detectedAt: 't0',
            conflict: 'merge-native',
            documentPath,
          }
        : null;
    },
  };
});

vi.doMock('@/hooks/use-skills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-skills')>();
  return {
    ...actual,
    useSkills: () => skillsState,
  };
});

function defaultTabs() {
  const folderId = folderTabId('docs/team');
  const assetId = assetTabId('images/cat.png');
  const newId = 'new-tab-1';
  return {
    assetId,
    folderId,
    newId,
    tabs: ['docs/team/notes.md', 'docs/team/spec.mdx', 'docs/team/readme.txt', folderId, assetId],
    visible: [
      'docs/team/notes.md',
      'docs/team/spec.mdx',
      'docs/team/readme.txt',
      folderId,
      assetId,
      newId,
    ],
  };
}

function resetState() {
  const { newId, tabs, visible } = defaultTabs();
  activePath = 'docs/team/spec.mdx';
  activeTabId = 'docs/team/spec.mdx';
  activeNewTabId = null;
  activeTarget = null;
  isNewTabActive = false;
  openTabs = tabs;
  visibleTabIds = visible;
  newTabIds = [newId];
  pinnedTabIds = [];
  previewTabId = null;
  pageMeta = new Map([
    ['docs/team/notes.md', { docExt: '.md' }],
    ['docs/team/spec.mdx', { docExt: '.mdx' }],
    ['docs/team/readme.txt', { docExt: '.txt' }],
  ]);
  conflictedDocs = new Set();
  focusedPaneId = 'pane-a';
  skillsState = { status: 'idle' };
  renderRealTabTargetMenuItems = false;
  activeDrag = null;
  dndContextProps.length = 0;
  sensorCalls.length = 0;
  sortableContextProps.length = 0;
  sortableOptions.length = 0;
  for (const fn of [
    activateTab,
    activateNewTab,
    closeNewTab,
    closeTab,
    closeTabs,
    openNewTab,
    pinTab,
    promoteTab,
    reopenClosedTab,
    reorderTabs,
    unpinTab,
    moveTabToNewPane,
    requestSkillDelete,
    requestSkillFileRename,
    scheduleClipboardWrite,
  ]) {
    fn.mockClear();
  }
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: undefined,
  });
  window.location.hash = '';
}

async function renderEditorTabs({
  dropIndicatorIndex = null,
  leading,
}: {
  dropIndicatorIndex?: number | null;
  leading?: ReactNode;
} = {}) {
  const { EditorTabs } = await import('./EditorTabs');
  const tabs = () => (
    <TooltipProvider>
      <EditorTabs dropIndicatorIndex={dropIndicatorIndex} paneId="pane-a" leading={leading} />
    </TooltipProvider>
  );
  const result = renderWithI18n(tabs());
  return { ...result, rerenderTabs: () => result.rerender(tabs()) };
}

function tabButton(name: string) {
  const button = screen
    .getAllByRole('button', { name })
    .find((element) => element.tagName === 'BUTTON' && !element.hasAttribute('data-sortable-id'));
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

describe('EditorTabs runtime behavior', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  test.each(['glossary.csv', 'settings.json', 'flow.mmd', 'sequence.mermaid', 'board.excalidraw'])(
    '%s without page metadata keeps its filename across tab and file-menu actions',
    async (documentPath) => {
      activePath = documentPath;
      activeTabId = documentPath;
      openTabs = [documentPath];
      visibleTabIds = [documentPath];
      newTabIds = [];
      pageMeta = new Map();
      renderRealTabTargetMenuItems = true;

      await renderEditorTabs();

      expect(tabButton(documentPath).textContent).toBe(documentPath);

      await userEvent.click(screen.getByRole('button', { name: `Close ${documentPath}` }));
      expect.soft(closeTab).toHaveBeenCalledWith(documentPath);

      await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      expect(screen.getByTestId('file-target-rename-dialog').textContent).toBe(documentPath);

      await userEvent.click(screen.getByRole('menuitem', { name: 'Relative path' }));
      expect.soft(scheduleClipboardWrite).toHaveBeenCalledWith(documentPath);
    },
  );

  test('a page whose stem looks like a code file shows its stem and renames by its file name', async () => {
    const documentPath = 'notes.ts.md';
    activePath = documentPath;
    activeTabId = documentPath;
    openTabs = [documentPath];
    visibleTabIds = [documentPath];
    newTabIds = [];
    pageMeta = new Map([[documentPath, { docExt: '.md' }]]);
    renderRealTabTargetMenuItems = true;

    await renderEditorTabs();

    const explicitMarkdownTab = screen
      .queryAllByRole('button', { name: 'notes.ts.md' })
      .find((element) => !element.hasAttribute('data-sortable-id'));
    expect.soft(explicitMarkdownTab?.textContent).toBe('notes.ts');

    await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect.soft(screen.getByTestId('file-target-rename-dialog').textContent).toBe('notes.ts.md');
  });

  test('renaming a tab whose name has a bidi override starts from the stored name', async () => {
    const documentPath = `inv${RLO}fdp.csv`;
    activePath = documentPath;
    activeTabId = documentPath;
    openTabs = [documentPath];
    visibleTabIds = [documentPath];
    newTabIds = [];
    pageMeta = new Map();
    renderRealTabTargetMenuItems = true;

    await renderEditorTabs();

    expect(tabButton(`inv${SHOWN_RLO}fdp.csv`).textContent).toBe(`inv${SHOWN_RLO}fdp.csv`);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(screen.getByTestId('file-target-rename-dialog').textContent).toBe(documentPath);
  });

  test('reuses the sidebar file actions for an editable skill-file tab', async () => {
    const skill = {
      scope: 'global',
      name: 'ask-matt',
      path: '.agents/skills/ask-matt/SKILL.md',
      absolutePath: '/Users/example/.agents/skills/ask-matt/SKILL.md',
      hosts: ['agents'],
      managed: false,
    };
    const filePath = 'agents/openai.yml';
    const skillTabId = skillFileTabId({ scope: 'global', name: skill.name, path: filePath });
    activePath = null;
    activeTabId = skillTabId;
    openTabs = [skillTabId];
    visibleTabIds = [skillTabId];
    newTabIds = [];
    skillsState = { status: 'ready', data: [skill] };

    await renderEditorTabs();

    const renameItem = screen.getByRole('menuitem', {
      name: `Rename skill file ${filePath}`,
    });
    expect(renameItem.getAttribute('data-menu-kind')).toBe('context');

    await userEvent.click(renameItem);
    expect(requestSkillFileRename).toHaveBeenCalledWith(skill, filePath);
  });

  test('uses the host-qualified owner for an editable skill-file tab', async () => {
    const agentsSkill = {
      scope: 'global',
      name: 'ask-matt',
      path: '.agents/skills/ask-matt/SKILL.md',
      hosts: ['agents'],
      managed: false,
    };
    const claudeSkill = {
      scope: 'global',
      name: 'ask-matt',
      path: '.claude/skills/ask-matt/SKILL.md',
      hosts: ['claude'],
      managed: false,
    };
    const filePath = 'agents/openai.yml';
    const skillTabId = skillFileTabId({
      scope: 'global',
      name: agentsSkill.name,
      path: filePath,
      host: 'agents',
    });
    activePath = null;
    activeTabId = skillTabId;
    openTabs = [skillTabId];
    visibleTabIds = [skillTabId];
    newTabIds = [];
    skillsState = { status: 'ready', data: [claudeSkill, agentsSkill] };

    await renderEditorTabs();

    await userEvent.click(
      screen.getByRole('menuitem', {
        name: `Rename skill file ${filePath}`,
      }),
    );
    expect(requestSkillFileRename).toHaveBeenCalledWith(agentsSkill, filePath);
  });

  test('does not expose file actions when a host-less skill-file owner is ambiguous', async () => {
    const filePath = 'agents/openai.yml';
    const skillTabId = skillFileTabId({ scope: 'global', name: 'ask-matt', path: filePath });
    activePath = null;
    activeTabId = skillTabId;
    openTabs = [skillTabId];
    visibleTabIds = [skillTabId];
    newTabIds = [];
    skillsState = {
      status: 'ready',
      data: [
        {
          scope: 'global',
          name: 'ask-matt',
          path: '.agents/skills/ask-matt/SKILL.md',
          hosts: ['agents'],
          managed: false,
        },
        {
          scope: 'global',
          name: 'ask-matt',
          path: '.claude/skills/ask-matt/SKILL.md',
          hosts: ['claude'],
          managed: false,
        },
      ],
    };

    await renderEditorTabs();

    expect(screen.queryByRole('menuitem', { name: `Rename skill file ${filePath}` })).toBeNull();
  });

  test('double-click and Keep open stabilize preview tabs without changing tab geometry', async () => {
    previewTabId = 'docs/team/notes.md';
    const { container, rerenderTabs } = await renderEditorTabs();
    const notesTab = () =>
      tabButton('docs/team/notes.md').closest<HTMLElement>('[data-editor-tab-sortable]');
    const notesWidth = () => notesTab()?.getBoundingClientRect().width;

    const previewButton = tabButton('docs/team/notes.md');
    const activeButton = tabButton('docs/team/spec.mdx');
    const activeTab = activeButton.closest<HTMLElement>('[data-editor-tab-sortable]');

    expect(notesTab()?.dataset.previewTab).toBe('true');
    expect(activeTab?.dataset.previewTab).toBeUndefined();
    expectVisualClassTokens(previewButton.className, ['italic']);
    expectVisualClassTokensAbsent(previewButton.className, ['font-semibold']);
    expectVisualClassTokens(activeButton.className, ['font-semibold']);
    expectVisualClassTokensAbsent(activeButton.className, ['italic']);
    const previewWidth = notesWidth();
    expect(previewWidth).toBeGreaterThan(0);

    await userEvent.dblClick(previewButton);
    expect(activateTab).toHaveBeenCalledWith('docs/team/notes.md');
    expect(promoteTab).toHaveBeenCalledWith('docs/team/notes.md');
    activeTabId = 'docs/team/notes.md';
    activePath = 'docs/team/notes.md';
    previewTabId = null;
    rerenderTabs();
    expect(notesTab()?.dataset.activeTab).toBe('true');
    expect(container.querySelectorAll('[data-preview-tab="true"]')).toHaveLength(0);
    expect(notesWidth()).toBe(previewWidth);

    activeTabId = 'docs/team/spec.mdx';
    activePath = 'docs/team/spec.mdx';
    previewTabId = 'docs/team/notes.md';
    rerenderTabs();
    expect(notesWidth()).toBe(previewWidth);
    activateTab.mockClear();
    promoteTab.mockClear();
    await userEvent.click(screen.getByTestId('editor-tab-context-keep-open'));
    expect(promoteTab).toHaveBeenCalledWith('docs/team/notes.md');
    expect(activateTab).not.toHaveBeenCalled();
    previewTabId = null;
    rerenderTabs();
    expect(notesTab()?.dataset.activeTab).toBeUndefined();
    expect(container.querySelectorAll('[data-preview-tab="true"]')).toHaveLength(0);
    expect(notesWidth()).toBe(previewWidth);
  });

  test('context actions close visible document tabs in bulk while routing empty tabs through closeNewTab', async () => {
    const { newId } = defaultTabs();
    pinnedTabIds = ['docs/team/readme.txt'];
    await renderEditorTabs();

    await userEvent.click(screen.getAllByRole('menuitem', { name: 'Close others' })[0]);

    expect(closeTabs).toHaveBeenCalledWith([
      'docs/team/spec.mdx',
      defaultTabs().folderId,
      defaultTabs().assetId,
    ]);
    expect(closeNewTab).toHaveBeenCalledWith(newId);

    closeTabs.mockClear();
    closeNewTab.mockClear();
    await userEvent.click(screen.getAllByRole('menuitem', { name: 'Close all unpinned' })[0]);

    expect(closeTabs).toHaveBeenCalledWith([
      'docs/team/notes.md',
      'docs/team/spec.mdx',
      defaultTabs().folderId,
      defaultTabs().assetId,
    ]);
    expect(closeNewTab).toHaveBeenCalledWith(newId);
  });

  test('context actions move document, folder, and blank tabs into a new pane', async () => {
    const { folderId, newId } = defaultTabs();
    await renderEditorTabs();

    await userEvent.click(screen.getAllByTestId('editor-tab-context-split-left')[0]);
    expect(moveTabToNewPane).toHaveBeenCalledWith('docs/team/notes.md', 'left');
    const announcement = screen.getByTestId('editor-tab-split-announcement');
    expect(announcement.getAttribute('aria-live')).toBe('polite');
    expect(announcement.textContent).toBe('Moved docs/team/notes.md to a new pane on the left.');

    await userEvent.click(screen.getAllByTestId('editor-tab-context-split-right')[1]);
    expect(moveTabToNewPane).toHaveBeenCalledWith('docs/team/spec.mdx', 'right');
    expect(announcement.textContent).toBe('Moved docs/team/spec.mdx to a new pane on the right.');

    const folderTabIndex = visibleTabIds.indexOf(folderId);
    await userEvent.click(screen.getAllByTestId('editor-tab-context-split-left')[folderTabIndex]);
    expect(moveTabToNewPane).toHaveBeenCalledWith(folderId, 'left');

    const blankTabIndex = visibleTabIds.indexOf(newId);
    await userEvent.click(screen.getAllByTestId('editor-tab-context-split-right')[blankTabIndex]);
    expect(moveTabToNewPane).toHaveBeenCalledWith(newId, 'right');
  });

  test('offers Open in New Window on document tabs only, and never on the web host', async () => {
    const { folderId, assetId, newId } = defaultTabs();

    await renderEditorTabs();
    expect(screen.queryAllByTestId('editor-tab-context-open-in-new-window')).toHaveLength(0);

    cleanup();
    const openNoteWindow = vi.fn(async () => ({ ok: true as const, outcome: 'created' as const }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { noteWindow: { open: openNoteWindow } },
    });
    await renderEditorTabs();

    const items = screen.getAllByTestId('editor-tab-context-open-in-new-window');
    const docTabCount = visibleTabIds.filter(
      (id) => id !== folderId && id !== assetId && id !== newId,
    ).length;
    expect(items).toHaveLength(docTabCount);
    expect(docTabCount).toBe(3);

    await userEvent.click(items[0] as HTMLElement);
    expect(openNoteWindow).toHaveBeenCalledWith('docs/team/notes.md', 'tab-menu');
  });

  test('popping a tab out leaves the origin tab list untouched', async () => {
    const openNoteWindow = vi.fn(async () => ({ ok: true as const, outcome: 'created' as const }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { noteWindow: { open: openNoteWindow } },
    });
    await renderEditorTabs();

    await userEvent.click(
      screen.getAllByTestId('editor-tab-context-open-in-new-window')[0] as HTMLElement,
    );

    expect(closeTab).not.toHaveBeenCalled();
    expect(closeTabs).not.toHaveBeenCalled();
    expect(moveTabToNewPane).not.toHaveBeenCalled();
  });

  test('disables move-to-pane actions when the pane has only one tab', async () => {
    activePath = 'docs/team/notes.md';
    activeTabId = 'docs/team/notes.md';
    openTabs = ['docs/team/notes.md'];
    visibleTabIds = ['docs/team/notes.md'];
    newTabIds = [];
    await renderEditorTabs();

    const moveLeft = screen.getByTestId('editor-tab-context-split-left') as HTMLButtonElement;
    const moveRight = screen.getByTestId('editor-tab-context-split-right') as HTMLButtonElement;

    expect(moveLeft.disabled).toBe(true);
    expect(moveRight.disabled).toBe(true);

    await userEvent.click(moveLeft, { force: true });
    await userEvent.click(moveRight, { force: true });
    expect(moveTabToNewPane).not.toHaveBeenCalled();
  });

  test('pin state changes close controls, menu actions, and middle-click behavior', async () => {
    pinnedTabIds = ['docs/team/readme.txt'];
    await renderEditorTabs();

    screen.getByRole('button', { name: 'Close docs/team/notes.md' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(closeTab).toHaveBeenCalledWith('docs/team/notes.md');

    const unpinButton = screen.getByRole('button', { name: 'Unpin docs/team/readme.txt' });
    expect(unpinButton.getAttribute('title')).toBeNull();
    expectVisualClassTokens(unpinButton.className, ['text-primary!']);
    await userEvent.click(unpinButton);
    expect(unpinTab).toHaveBeenCalledWith('docs/team/readme.txt');

    await userEvent.click(screen.getAllByRole('menuitem', { name: 'Pin tab' })[0]);
    expect(pinTab).toHaveBeenCalledWith('docs/team/notes.md');

    await userEvent.click(screen.getAllByRole('menuitem', { name: 'Unpin tab' })[0]);
    expect(unpinTab).toHaveBeenCalledWith('docs/team/readme.txt');

    await userEvent.click(
      tabButton('docs/team/readme.txt').closest<HTMLElement>('[data-sortable-id]') ??
        tabButton('docs/team/readme.txt'),
      { button: 'middle' },
    );
    expect(closeTab).not.toHaveBeenCalledWith('docs/team/readme.txt');
  });

  test('tab context menus and active tab styling are visible behavior, not source-shape details', async () => {
    conflictedDocs.add('docs/team/notes.md');
    await renderEditorTabs();

    const conflictedTabButton = screen.getByRole('button', {
      name: 'docs/team/notes.md (conflict)',
    });
    expect(conflictedTabButton).toBeTruthy();
    expect(conflictedTabButton.getAttribute('title')).toBeNull();
    expect(screen.getByTestId('editor-tab-conflict-badge').getAttribute('aria-hidden')).toBe(
      'true',
    );
    expect(screen.getAllByRole('menuitem', { name: 'Close' }).length).toBeGreaterThan(0);
    const closeOthersItems = screen.getAllByRole('menuitem', { name: 'Close others' });
    expect(closeOthersItems.length).toBeGreaterThan(0);
    expect(closeOthersItems[0]?.querySelector('svg.lucide-copy-x')).not.toBeNull();
    expect(screen.getAllByRole('menuitem', { name: 'Close all' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('menuitem', { name: 'Pin tab' }).length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('context-menu-separator').length).toBeGreaterThan(0);
    const activeSortable = screen
      .getAllByRole('button', { name: 'docs/team/spec.mdx' })
      .find((element) => element.tagName === 'BUTTON')
      ?.closest('[data-sortable-id]') as HTMLElement;
    expectVisualClassTokens(activeSortable.className, [
      'rounded-md',
      'bg-sidebar-selected',
      'text-sidebar-selected-foreground',
    ]);
    expectVisualClassTokensAbsent(activeSortable.className, [
      'rounded-t-lg',
      'border-b-0',
      'bg-background',
    ]);

    const inactiveClose = within(
      conflictedTabButton.closest('[data-sortable-id]') as HTMLElement,
    ).getByRole('button', { name: 'Close docs/team/notes.md' });
    expectVisualClassTokens(inactiveClose.className, ['absolute', 'right-1']);
    expectVisualClassTokensAbsent(inactiveClose.className, [
      'bg-background/80',
      'backdrop-blur-sm',
    ]);
    expectVisualClassTokensAbsent(inactiveClose.className, ['mr-1']);

    const placeholderClose = screen.getByTestId('editor-new-tab-placeholder-close');
    expectVisualClassTokens(placeholderClose.className, [
      'pointer-events-none',
      'opacity-0',
      'group-hover:pointer-events-auto',
    ]);
  });
});
