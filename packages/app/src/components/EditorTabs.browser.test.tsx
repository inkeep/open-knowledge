import type { AnimateLayoutChanges, UseSortableArguments } from '@dnd-kit/sortable';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { PageMeta } from '@/components/PageListContext';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { assetTabId, folderTabId, skillFileTabId } from '@/editor/editor-tabs';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { markSessionTabsHost } from '@/lib/session-tabs-host';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { tabStripEdgePixels } from './tab-strip-pixels.test-helper';

let activeDocName: string | null = 'docs/team/spec.mdx';
let activeTabId: string | null = 'docs/team/spec.mdx';
let activeNewTabId: string | null = null;
let activeTarget: unknown = null;
let isNewTabActive = false;
let openTabs: string[] = [];
let visibleTabIds: string[] = [];
let newTabIds: string[] = [];
let pinnedTabIds: string[] = [];
let previewTabId: string | null = null;
let pageMeta: Map<string, PageMeta> = new Map();
let focusedPaneId = 'pane-a';
let skillsState: unknown = { status: 'idle' };

const activateTab = vi.fn((_tabId: string) => {});
const activateNewTab = vi.fn((_tabId: string) => {});
const closeNewTab = vi.fn((_tabId: string) => {});
const closeTab = vi.fn((_tabId: string) => {});
const closeTabs = vi.fn((_tabIds: readonly string[]) => {});
const openNewTab = vi.fn(() => {});
const pinTab = vi.fn((_tabId: string) => {});
const promoteTab = vi.fn((_tabId: string) => {});
const reopenClosedTab = vi.fn(() => {});
const reorderTabs = vi.fn(() => {});
const unpinTab = vi.fn((_tabId: string) => {});
const moveTabToNewPane = vi.fn(() => 'pane-new' as string | null);

const PRIMARY_MODIFIER = isMacOS() ? 'Meta' : 'Control';

function withPrimary(keys: string): string {
  return `{${PRIMARY_MODIFIER}>}${keys}{/${PRIMARY_MODIFIER}}`;
}

const MODIFIER_CODES = new Set([
  'AltLeft',
  'AltRight',
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'ShiftLeft',
  'ShiftRight',
]);

const dndContextProps: unknown[] = [];
const sensorCalls: unknown[] = [];
const sortableContextProps: Array<{ items: unknown[]; strategy: unknown }> = [];
const sortableOptions: UseSortableArguments[] = [];

const SORTING_LAYOUT_CHANGE: Parameters<AnimateLayoutChanges>[0] = {
  active: null,
  containerId: 'pane-a',
  id: 'docs/team/notes.md',
  index: 0,
  isDragging: false,
  isSorting: true,
  items: ['docs/team/notes.md', 'docs/team/spec.mdx'],
  newIndex: 1,
  previousContainerId: 'pane-a',
  previousItems: ['docs/team/spec.mdx', 'docs/team/notes.md'],
  transition: { duration: 200, easing: 'ease' },
  wasDragging: true,
};

vi.doMock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: ComponentProps<typeof actual.DndContext>) => {
      dndContextProps.push(props);
      return <actual.DndContext {...props} />;
    },
    useSensor: (...args: Parameters<typeof actual.useSensor>) => {
      sensorCalls.push(args);
      return actual.useSensor(...args);
    },
  };
});

vi.doMock('@dnd-kit/sortable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/sortable')>();
  return {
    ...actual,
    SortableContext: (props: ComponentProps<typeof actual.SortableContext>) => {
      sortableContextProps.push({ items: [...props.items], strategy: props.strategy });
      return <actual.SortableContext {...props} />;
    },
    useSortable: (options: UseSortableArguments) => {
      sortableOptions.push(options);
      return actual.useSortable(options);
    },
  };
});

vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    useSkillActions: () => ({ dialogs: <div data-testid="skill-action-dialogs" /> }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    isBlobRunnerNewTabId: () => false,
    useDocumentContext: () => ({
      activeDocName,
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
            (activeDocName ? { kind: 'doc', target: activeDocName, docName: activeDocName } : null),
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
    usePageList: () => pageListDouble({ pageMeta }),
  };
});

vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useDocConflict: () => null,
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

function pageMetaWithExt(docExt: string): PageMeta {
  return { docExt, modified: '2026-01-01T00:00:00.000Z', size: 0 };
}

function resetState() {
  const { newId, tabs, visible } = defaultTabs();
  activeDocName = 'docs/team/spec.mdx';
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
    ['docs/team/notes.md', pageMetaWithExt('.md')],
    ['docs/team/spec.mdx', pageMetaWithExt('.mdx')],
    ['docs/team/readme.txt', pageMetaWithExt('.txt')],
  ]);
  focusedPaneId = 'pane-a';
  skillsState = { status: 'idle' };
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
  ]) {
    fn.mockClear();
  }
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: undefined,
  });
}

async function renderEditorTabs({
  dropIndicatorIndex = null,
  leading,
}: {
  dropIndicatorIndex?: number | null;
  leading?: ReactNode;
} = {}) {
  const { EditorTabs } = await import('./EditorTabs');
  return renderWithI18n(
    <TooltipProvider>
      <EditorTabs dropIndicatorIndex={dropIndicatorIndex} paneId="pane-a" leading={leading} />
    </TooltipProvider>,
  );
}

const NARROW_TAB_ROW_WIDTH = 320;

async function renderNarrowEditorTabs(direction: 'ltr' | 'rtl' = 'ltr') {
  const { EditorTabs } = await import('./EditorTabs');
  const layout = () => (
    <TooltipProvider>
      <div dir={direction} style={{ width: NARROW_TAB_ROW_WIDTH }}>
        <EditorTabs paneId="pane-a" />
      </div>
    </TooltipProvider>
  );
  const view = renderWithI18n(layout());
  return { container: view.container, rerender: () => view.rerender(layout()) };
}

async function renderTabsInScrollingLayout({ spacerAbove }: { spacerAbove: number }) {
  const { EditorTabs } = await import('./EditorTabs');
  const layout = () => (
    <TooltipProvider>
      <div data-testid="outer-layout" style={{ height: 160, overflowY: 'auto' }}>
        <div style={{ height: spacerAbove }} />
        <div style={{ width: NARROW_TAB_ROW_WIDTH }}>
          <EditorTabs paneId="pane-a" />
        </div>
        <div style={{ height: 600 }} />
      </div>
    </TooltipProvider>
  );
  const view = renderWithI18n(layout());
  return {
    container: view.container,
    outerLayout: screen.getByTestId('outer-layout'),
    rerender: () => view.rerender(layout()),
  };
}

function requireElement(root: ParentNode, selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Expected ${selector}`);
  return element;
}

function tabButton(name: string) {
  const button = screen
    .getAllByRole('button', { name })
    .find(
      (element) =>
        element.tagName === 'BUTTON' && !element.hasAttribute('data-editor-tab-sortable'),
    );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

describe('EditorTabs runtime behavior', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  test('renders markdown doc labels without extensions while preserving full-path accessible names', async () => {
    await renderEditorTabs();

    const markdownTab = tabButton('docs/team/notes.md');
    expect(markdownTab.textContent).toBe('notes');
    expect(markdownTab.getAttribute('title')).toBeNull();
    expect(
      markdownTab.closest('[data-editor-tab-sortable]')?.getAttribute('aria-keyshortcuts'),
    ).toBe('Meta+1 Control+1');

    const mdxTab = tabButton('docs/team/spec.mdx');
    expect(mdxTab.textContent).toBe('spec');
    expect(mdxTab.getAttribute('title')).toBeNull();
    expect(mdxTab.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current')).toBe('page');

    const txtTab = tabButton('docs/team/readme.txt');
    expect(txtTab.textContent).toBe('readme.txt');
    expect(txtTab.getAttribute('title')).toBeNull();
  });

  test('advertises pane-local tab shortcuts only in the focused pane', async () => {
    focusedPaneId = 'pane-b';
    const { container } = await renderEditorTabs();

    const sortableTabs = container.querySelectorAll('[data-editor-tab-sortable]');
    expect(sortableTabs).toHaveLength(visibleTabIds.length);
    for (const tab of sortableTabs) {
      expect(tab.getAttribute('aria-keyshortcuts')).toBeNull();
    }
  });

  test('pairs every tab surface with its own foreground token', async () => {
    const { container } = await renderEditorTabs();

    const inactiveShell = container.querySelector<HTMLElement>(
      '[data-editor-tab-sortable]:not([data-active-tab])',
    );
    expectVisualClassTokens(inactiveShell?.className, [
      'hover:bg-sidebar-hover',
      'hover:text-sidebar-hover-foreground',
      'focus-visible:bg-sidebar-hover',
      'focus-visible:text-sidebar-hover-foreground',
    ]);
    expectVisualClassTokensAbsent(inactiveShell?.className, [
      'hover:text-foreground',
      'focus-visible:text-foreground',
    ]);
  });

  test('keeps the active tab bold in an unfocused pane, and on its own surface', async () => {
    focusedPaneId = 'pane-b';
    const { container } = await renderEditorTabs();

    expectVisualClassTokens(tabButton('docs/team/spec.mdx').className, ['font-semibold']);

    const shell = container.querySelector<HTMLElement>('[data-active-tab="true"]');
    expectVisualClassTokens(shell?.className, [
      'bg-sidebar-hover',
      'text-sidebar-hover-muted-foreground',
    ]);
    expectVisualClassTokensAbsent(shell?.className, ['bg-sidebar-selected']);
  });

  test('keeps folder, asset, and new-tab branches closeable and independently activatable', async () => {
    const { assetId, folderId, newId } = defaultTabs();
    await renderEditorTabs();

    const folderTab = tabButton('docs/team/');
    expect(folderTab.textContent).toBe('docs/team/');
    await userEvent.click(folderTab);
    expect(activateTab).toHaveBeenCalledWith(folderId);

    const assetTab = tabButton('images/cat.png');
    expect(assetTab.textContent).toBe('images/cat.png');
    await userEvent.click(assetTab);
    expect(activateTab).toHaveBeenCalledWith(assetId);

    const activateNewTabButton = screen.getByRole('button', { name: 'Activate new tab' });
    await userEvent.click(activateNewTabButton);
    expect(activateNewTab).toHaveBeenCalledWith(newId);

    await userEvent.hover(activateNewTabButton);
    await userEvent.click(screen.getByRole('button', { name: 'Close new tab' }));
    expect(closeNewTab).toHaveBeenCalledWith(newId);

    await userEvent.click(screen.getByTestId('editor-new-tab-button'));
    expect(openNewTab).toHaveBeenCalledTimes(1);
  });

  test('Electron host makes tab-strip backgrounds draggable while controls opt out', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {},
    });

    const { container } = await renderEditorTabs();
    const root = container.firstElementChild as HTMLElement;
    const overflowRoot = root.firstElementChild as HTMLElement;
    const scrollViewport = container.querySelector<HTMLElement>(
      '[data-editor-tab-scroll]',
    )?.parentElement;
    const newTabButton = screen.getByTestId('editor-new-tab-button');

    expect(root.getAttribute('data-editor-pane-tabs')).toBe('pane-a');
    expect(root.getAttribute('data-electron-drag')).toBe('');
    expectVisualClassTokens(root.className, ['[-webkit-app-region:drag]']);
    expectVisualClassTokensAbsent(root.className, ['[-webkit-app-region:no-drag]']);
    expect(overflowRoot.getAttribute('data-electron-drag')).toBe('');
    expectVisualClassTokens(overflowRoot.className, [
      'flex',
      'items-center',
      'gap-px',
      'min-w-0',
      'flex-1',
      'self-stretch',
      '[-webkit-app-region:drag]',
    ]);
    expectVisualClassTokensAbsent(overflowRoot.className, ['[-webkit-app-region:no-drag]']);
    expect(scrollViewport).toBeTruthy();
    expectVisualClassTokens(scrollViewport?.className, ['[-webkit-app-region:no-drag]']);
    expectVisualClassTokens(newTabButton.className, ['[-webkit-app-region:no-drag]']);
  });

  test('a leading control sits in the tab row ahead of the tabs, as an ordinary row item', async () => {
    const { container } = await renderEditorTabs({
      leading: <button type="button">Files</button>,
    });
    const root = container.firstElementChild as HTMLElement;
    const leading = screen.getByRole('button', { name: 'Files' });
    const firstTab = container.querySelector('[data-editor-tab-sortable]') as HTMLElement;

    expect(leading.parentElement).toBe(root);
    expect(root.firstElementChild).toBe(leading);
    expect(
      leading.compareDocumentPosition(firstTab) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expectVisualClassTokens(root.className, ['flex', 'h-11', 'ps-2']);
    expectVisualClassTokensAbsent(root.className, [
      'pl-[calc(var(--editor-header-leading-offset,0px)+var(--editor-header-leading-width,0px)+0.5rem)]',
      'pr-[var(--editor-header-trailing-width,0px)]',
    ]);
  });

  test('without a leading control the row opens straight onto the tabs', async () => {
    const { container } = await renderEditorTabs();
    const root = container.firstElementChild as HTMLElement;

    expect(root.firstElementChild?.hasAttribute('data-editor-tab-overflow-root')).toBe(true);
  });

  test('keeps every tab kind at the same wider resting width whether active or inactive', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1024, 600);
    await commands.parkPointerOutsideViewport();
    const { container } = await renderEditorTabs();
    const scrollStrip = requireElement(container, '[data-editor-tab-scroll]');
    const sortableTabs = [...scrollStrip.querySelectorAll('[data-editor-tab-sortable]')];

    expect(sortableTabs).toHaveLength(6);
    const activeTab = within(scrollStrip).getByRole('button', { current: 'page' });
    expect(within(activeTab).getByRole('button', { name: 'docs/team/spec.mdx' })).toBeVisible();
    for (const tab of sortableTabs) {
      expect(tab.getBoundingClientRect().width, tab.textContent ?? undefined).toBe(128);
    }
    expect(scrollStrip.scrollWidth).toBe(scrollStrip.clientWidth);

    const folderButton = tabButton('docs/team/');
    expect(folderButton).toBeVisible();
    expect(folderButton.innerText).toBe('docs/team/');

    const assetButton = tabButton('images/cat.png');
    expect(assetButton).toBeVisible();
    expect(assetButton.innerText).toBe('images/cat.png');

    const newTabButton = screen.getByTestId('editor-new-tab-button');
    expect(newTabButton).toBeVisible();
    expect(newTabButton.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      scrollStrip.getBoundingClientRect().right,
    );
  });

  test('does not scroll outer layout when a unified-header tab strip mounts', async () => {
    const { container, outerLayout, rerender } = await renderTabsInScrollingLayout({
      spacerAbove: 400,
    });
    const tabRow = requireElement(container, '[data-editor-pane-tabs]');
    expect(tabRow.getBoundingClientRect().top).toBeGreaterThan(
      outerLayout.getBoundingClientRect().bottom,
    );

    expect(outerLayout.scrollTop).toBe(0);

    activeDocName = 'docs/team/readme.txt';
    activeTabId = 'docs/team/readme.txt';
    rerender();

    expect(outerLayout.scrollTop).toBeGreaterThan(0);
  });

  test('scrolls a newly selected tab clear of the fade without smooth motion', async () => {
    const { container, outerLayout, rerender } = await renderTabsInScrollingLayout({
      spacerAbove: 40,
    });
    const scrollStrip = requireElement(container, '[data-editor-tab-scroll]');
    const readmeTab = requireElement(container, '[data-editor-tab-id="docs/team/readme.txt"]');
    expect(readmeTab.getBoundingClientRect().right).toBeGreaterThan(
      scrollStrip.getBoundingClientRect().right,
    );

    activeDocName = 'docs/team/readme.txt';
    activeTabId = 'docs/team/readme.txt';
    rerender();

    const stripBox = scrollStrip.getBoundingClientRect();
    const tabBox = readmeTab.getBoundingClientRect();
    expect(scrollStrip.scrollLeft).toBeGreaterThan(0);
    expect(tabBox.left).toBeGreaterThanOrEqual(stripBox.left);
    const clearance = 4 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    expect(stripBox.right - tabBox.right).toBeCloseTo(clearance, 0);
    expect(outerLayout.scrollTop).toBe(0);
  });

  test('maps a vertical wheel gesture to the overflowing tab strip', async () => {
    activeDocName = 'docs/team/notes.md';
    activeTabId = activeDocName;
    const { container } = await renderNarrowEditorTabs();
    const scrollStrip = requireElement(container, '[data-editor-tab-scroll]');
    expect(scrollStrip.scrollWidth).toBeGreaterThan(scrollStrip.clientWidth + 64);
    await userEvent.wheel(scrollStrip, { delta: { y: 64 } });
    await expect.poll(() => scrollStrip.scrollLeft).toBe(64);
  });

  test.for(['ltr', 'rtl'] as const)(
    'grows the tab fade from the hidden scroll distance in %s',
    async (direction, { signal }) => {
      activeDocName = 'docs/team/notes.md';
      activeTabId = activeDocName;
      const { container, rerender } = await renderNarrowEditorTabs(direction);
      const frame = requireElement(container, '[dir]');
      const strip = requireElement(frame, '[data-editor-tab-scroll]');
      frame.style.backgroundColor = 'white';
      strip.style.backgroundColor = 'black';
      const fullFade = 4 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const scrollRange = strip.scrollWidth - strip.clientWidth;
      expect(scrollRange).toBeGreaterThan(fullFade * 2 + 16);
      expect(getComputedStyle(strip).scrollbarWidth).toBe('none');
      expect(strip.scrollLeft).toBe(0);

      const readEdges = async () => {
        const pixels = await tabStripEdgePixels(strip);
        return direction === 'rtl'
          ? { start: pixels.right, end: pixels.left }
          : { start: pixels.left, end: pixels.right };
      };
      for (const [distance, startBand, endBand] of [
        [0, 0, fullFade],
        [16, 16, fullFade],
        [fullFade + 16, fullFade, fullFade],
        [scrollRange - 16, fullFade, 16],
        [scrollRange, fullFade, 0],
      ] as const) {
        if (distance > 0) {
          const scrolled = new Promise<void>((resolve) => {
            strip.addEventListener('scroll', () => resolve(), { once: true, signal });
          });
          strip.scrollLeft = direction === 'rtl' ? -distance : distance;
          expect(Math.abs(strip.scrollLeft)).toBe(distance);
          await scrolled;
        }
        const { start, end } = await readEdges();
        for (const [readPixel, band] of [
          [start, startBand],
          [end, endBand],
        ] as const) {
          if (band > 0) {
            const halfway = readPixel(Math.floor(band / 2));
            expect(halfway).toBeGreaterThan(100);
            expect(halfway).toBeLessThan(155);
          }
          expect(readPixel(Math.ceil(band))).toBeLessThan(10);
        }
      }

      openTabs = openTabs.slice(0, 2);
      visibleTabIds = openTabs;
      rerender();
      expect(strip.scrollWidth).toBe(strip.clientWidth);
      const { start, end } = await readEdges();
      expect(start(0)).toBeLessThan(10);
      expect(end(0)).toBeLessThan(10);
    },
  );

  test('suppresses the native outline on the mouse-focused tab title', async () => {
    await renderEditorTabs();

    const titleButton = tabButton('docs/team/spec.mdx');
    const sortableTab = titleButton.closest<HTMLElement>('[data-editor-tab-sortable]');

    expectVisualClassTokens(titleButton.className, ['outline-none']);
    expectVisualClassTokens(sortableTab?.className ?? '', [
      'focus-visible:ring-2',
      'focus-visible:ring-ring/50',
    ]);
  });

  test('double-click stabilizes folder and asset tabs', async () => {
    const { assetId, folderId } = defaultTabs();
    await renderEditorTabs();

    await userEvent.dblClick(tabButton('docs/team/'));
    expect(promoteTab).toHaveBeenCalledWith(folderId);

    promoteTab.mockClear();
    await userEvent.dblClick(tabButton('images/cat.png'));
    expect(promoteTab).toHaveBeenCalledWith(assetId);
  });

  test('uses one truncation owner for every path-based tab while preserving its full label', async () => {
    const folderId = folderTabId('wiki/modules');
    const assetId = assetTabId('images/brand/logo.png');
    const skillId = skillFileTabId({
      scope: 'project',
      name: 'release-notes',
      path: 'references/publishing.md',
    });
    openTabs = [folderId, assetId, skillId];
    visibleTabIds = [folderId, assetId, skillId];
    newTabIds = [];

    await renderEditorTabs();

    const pathTabs = [
      tabButton('wiki/modules/'),
      tabButton('images/brand/logo.png'),
      tabButton('references/publishing.md'),
    ];
    expect(pathTabs.map((tab) => tab.textContent)).toEqual([
      'wiki/modules/',
      'images/brand/logo.png',
      'references/publishing.md',
    ]);
    expect(pathTabs.map((tab) => tab.querySelectorAll('.truncate').length)).toEqual([1, 1, 1]);
  });

  test('leaves the shared dnd context to the workspace and registers pane-owned sortables', async () => {
    await renderEditorTabs();
    const { horizontalListSortingStrategy } = await import('@dnd-kit/sortable');

    expect(dndContextProps).toHaveLength(0);
    expect(sensorCalls).toHaveLength(0);
    expect(sortableContextProps.at(-1)).toEqual({
      items: visibleTabIds,
      strategy: horizontalListSortingStrategy,
    });
    expect(sortableOptions[0]?.data).toMatchObject({
      kind: 'editor-tab',
      paneId: 'pane-a',
      tabId: 'docs/team/notes.md',
      splittable: true,
    });
    expect(sortableOptions.at(-1)?.data).toMatchObject({
      kind: 'editor-tab',
      paneId: 'pane-a',
      tabId: defaultTabs().newId,
      splittable: true,
    });
    expect(sortableOptions.every((options) => options.transition === null)).toBe(true);
    expect(
      sortableOptions.every(
        (options) => options.animateLayoutChanges?.(SORTING_LAYOUT_CHANGE) === false,
      ),
    ).toBe(true);
  });

  test('shows a static primary separator at the requested drop boundary', async () => {
    const { container } = await renderEditorTabs({ dropIndicatorIndex: 1 });

    const indicators = container.querySelectorAll<HTMLElement>('[data-editor-tab-drop-indicator]');
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.dataset.editorTabDropIndicator).toBe('before');
    expect(indicators[0]?.closest('[data-editor-tab-id]')?.getAttribute('data-editor-tab-id')).toBe(
      visibleTabIds[1],
    );
    expectVisualClassTokens(indicators[0]?.className ?? '', [
      'bg-primary',
      'w-0.5',
      'rounded-full',
      'left-0',
    ]);
    expectVisualClassTokensAbsent(indicators[0]?.className ?? '', ['transition']);
  });

  test('fades active and hovered inactive tab titles before the close button', async () => {
    await renderEditorTabs();

    const activeTitle = tabButton('docs/team/spec.mdx').querySelector<HTMLElement>(
      '[data-editor-tab-title-overflow="fade"]',
    );
    expect(activeTitle).not.toBeNull();
    expectVisualClassTokens(activeTitle?.className ?? '', [
      'flex-1',
      'overflow-hidden',
      'whitespace-nowrap',
      'mask-r-from-[calc(100%-1.5rem)]',
      'mask-r-to-[100%]',
    ]);
    expectVisualClassTokensAbsent(activeTitle?.className ?? '', ['truncate']);

    const inactiveTitle = tabButton('docs/team/notes.md').querySelector<HTMLElement>(
      '[data-editor-tab-title-overflow="ellipsis"]',
    );
    expect(inactiveTitle).not.toBeNull();
    expectVisualClassTokens(inactiveTitle?.className ?? '', [
      'truncate',
      'group-hover:text-clip',
      'group-hover:mask-r-from-[calc(100%-3rem)]',
      'group-hover:mask-r-to-[calc(100%-1.5rem)]',
    ]);
    expect(inactiveTitle?.className.split(/\s+/)).not.toContain('mask-r-to-[100%]');

    const inactiveFolderTitle = tabButton('docs/team/').querySelector<HTMLElement>(
      '[data-editor-tab-title-overflow="ellipsis"]',
    );
    expectVisualClassTokens(inactiveFolderTitle?.className ?? '', [
      'group-hover:text-clip',
      'group-hover:mask-r-from-[calc(100%-3rem)]',
      'group-hover:mask-r-to-[calc(100%-1.5rem)]',
    ]);
  });

  test('does not fade the fixed new-tab label', async () => {
    const { newId } = defaultTabs();
    activeDocName = null;
    activeTabId = null;
    activeNewTabId = newId;
    isNewTabActive = true;
    await renderEditorTabs();

    const title = screen
      .getByTestId('editor-new-tab-placeholder-button')
      .querySelector<HTMLElement>('[data-editor-tab-title-overflow]');

    expect(title?.getAttribute('data-editor-tab-title-overflow')).toBe('ellipsis');
    expectVisualClassTokens(title?.className ?? '', ['truncate']);
    expectVisualClassTokensAbsent(title?.className ?? '', [
      'mask-r-from-[calc(100%-1.5rem)]',
      'mask-r-to-[100%]',
      'group-hover:mask-r-from-[calc(100%-3rem)]',
      'group-hover:mask-r-to-[100%]',
    ]);
  });

  test('preserves a pane-local new-tab interleave', async () => {
    const { newId, tabs } = defaultTabs();
    visibleTabIds = [tabs[0], newId, ...tabs.slice(1)];

    await renderEditorTabs();

    expect(sortableContextProps.at(-1)?.items).toEqual(visibleTabIds);
  });

  test('handles tab keyboard shortcuts for create, navigation, jump, and reopen', async () => {
    const { newId } = defaultTabs();
    await renderEditorTabs();

    await userEvent.keyboard(withPrimary('t'));
    expect(openNewTab).toHaveBeenCalledTimes(1);

    await userEvent.keyboard('{Control>}{Tab}{/Control}');
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/readme.txt');

    await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/notes.md');

    await userEvent.keyboard(withPrimary('1'));
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/notes.md');

    await userEvent.keyboard(withPrimary('9'));
    expect(activateNewTab).toHaveBeenLastCalledWith(newId);

    await userEvent.keyboard(withPrimary('{Shift>}T{/Shift}'));
    expect(reopenClosedTab).toHaveBeenCalledTimes(1);

    activateNewTab.mockClear();
    activateTab.mockClear();
    await userEvent.keyboard(withPrimary('7'));
    expect(activateNewTab).not.toHaveBeenCalled();
    expect(activateTab).not.toHaveBeenCalled();
  });

  test('tab cycling shortcuts wrap from last to first and first to last', async () => {
    const { newId } = defaultTabs();
    activeDocName = null;
    activeTabId = null;
    activeNewTabId = newId;
    isNewTabActive = true;
    await renderEditorTabs();

    await userEvent.keyboard('{Control>}{Tab}{/Control}');
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/notes.md');

    cleanup();
    resetState();
    activeDocName = 'docs/team/notes.md';
    activeTabId = 'docs/team/notes.md';
    await renderEditorTabs();

    await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
    expect(activateNewTab).toHaveBeenLastCalledWith(newId);
  });

  test('modifier hold delays per-tab shortcut hints and non-active close affordances', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderEditorTabs();

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close docs/team/notes.md' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close new tab' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );

    act(() => {
      vi.advanceTimersByTime(999);
    });

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close docs/team/notes.md' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );

    act(() => {
      vi.advanceTimersByTime(1);
    });

    expect(
      screen.getAllByTestId('editor-tab-shortcut-hint').map((node) => node.textContent),
    ).toEqual(['⌘1', '⌘2', '⌘3', '⌘4', '⌘5', '⌘6']);
    for (const hint of screen.getAllByTestId('editor-tab-shortcut-hint')) {
      expectVisualClassTokens(hint.className, ['mr-1', 'w-fit', 'shrink-0']);
      expectVisualClassTokensAbsent(hint.className, ['absolute', 'animate-in', 'zoom-in-95']);
    }
    expect(screen.queryByRole('button', { name: 'Close docs/team/notes.md' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close new tab' })).toBeNull();

    fireEvent.blur(window);

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Close docs/team/notes.md' })).toBeTruthy();

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getAllByTestId('editor-tab-shortcut-hint')).toHaveLength(6);

    await userEvent.keyboard('{/Meta}');

    await expect.poll(() => screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Close docs/team/notes.md' })).toBeTruthy();
  });
});

describe('EditorTabs shortcuts with the editor hidden', () => {
  beforeEach(() => {
    resetState();
    __resetPaneVisibilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
  });

  test.each([
    { shortcut: 'tab-new', keys: () => withPrimary('t'), performs: openNewTab },
    {
      shortcut: 'tab-reopen-closed',
      keys: () => withPrimary('{Shift>}T{/Shift}'),
      performs: reopenClosedTab,
    },
    { shortcut: 'tab-next', keys: () => '{Control>}{Tab}{/Control}', performs: activateTab },
    {
      shortcut: 'tab-previous',
      keys: () => '{Control>}{Shift>}{Tab}{/Shift}{/Control}',
      performs: activateTab,
    },
    { shortcut: 'jump to tab 1', keys: () => withPrimary('1'), performs: activateTab },
  ])('$shortcut shows a hidden editor before acting', async ({ keys, performs }) => {
    const log: Array<PaneVisibilityRequest | 'act'> = [];
    paneVisibilityStore.subscribeRequests((request) => log.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    performs.mockImplementation(() => log.push('act'));
    onTestFinished(() => {
      performs.mockReset();
    });
    await renderEditorTabs();

    await userEvent.keyboard(keys());

    expect(log).toEqual([{ pane: 'editor', open: true }, 'act']);
  });
});

describe('EditorTabs global chords — overlay gate', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  async function renderTabsUnderOverlay() {
    const { EditorTabs } = await import('./EditorTabs');
    const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
      '@/components/ui/dialog'
    );
    const view = renderWithI18n(
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>Search files and commands</DialogDescription>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    );
    await expect.poll(() => screen.queryByRole('dialog')).not.toBeNull();
    return view;
  }

  const newTab = () => withPrimary('t');
  const reopenClosed = () => withPrimary('{Shift>}t{/Shift}');
  const jumpToFirst = () => withPrimary('1');
  const nextTab = () => '{Control>}{Tab}{/Control}';

  test('⌘T opens a tab with no overlay, and does not while one is open', async () => {
    await renderEditorTabs();
    await userEvent.keyboard(newTab());
    expect(openNewTab).toHaveBeenCalledTimes(1);

    cleanup();
    resetState();

    await renderTabsUnderOverlay();
    await userEvent.keyboard(newTab());
    expect(openNewTab).not.toHaveBeenCalled();
  });

  test('⇧⌘T reopens a closed tab with no overlay, and does not while one is open', async () => {
    await renderEditorTabs();
    await userEvent.keyboard(reopenClosed());
    expect(reopenClosedTab).toHaveBeenCalledTimes(1);

    cleanup();
    resetState();

    await renderTabsUnderOverlay();
    await userEvent.keyboard(reopenClosed());
    expect(reopenClosedTab).not.toHaveBeenCalled();
  });

  test('⌘1 jumps to a tab with no overlay, and does not while one is open', async () => {
    await renderEditorTabs();
    await userEvent.keyboard(jumpToFirst());
    expect(activateTab).toHaveBeenCalledTimes(1);

    cleanup();
    resetState();

    await renderTabsUnderOverlay();
    await userEvent.keyboard(jumpToFirst());
    expect(activateTab).not.toHaveBeenCalled();
  });

  test('⌃Tab cycles tabs with no overlay, and does not while one is open', async () => {
    await renderEditorTabs();
    await userEvent.keyboard(nextTab());
    expect(activateTab).toHaveBeenCalledTimes(1);

    cleanup();
    resetState();

    await renderTabsUnderOverlay();
    await userEvent.keyboard(nextTab());
    expect(activateTab).not.toHaveBeenCalled();
  });

  test('leaves unclaimed chords alone while an overlay is open', async () => {
    await renderTabsUnderOverlay();

    const reachedDocument: string[] = [];
    const prevented: string[] = [];
    const recordReach = (event: KeyboardEvent) => {
      if (!MODIFIER_CODES.has(event.code)) reachedDocument.push(event.code);
    };
    const recordPrevented = (event: KeyboardEvent) => {
      if (!MODIFIER_CODES.has(event.code) && event.defaultPrevented) prevented.push(event.code);
    };
    document.addEventListener('keydown', recordReach);
    window.addEventListener('keydown', recordPrevented);
    onTestFinished(() => {
      document.removeEventListener('keydown', recordReach);
      window.removeEventListener('keydown', recordPrevented);
    });

    for (const key of ['c', 'v', 'x', 'a', 'z']) {
      await userEvent.keyboard(withPrimary(key));
    }
    await userEvent.keyboard(withPrimary('{Shift>}z{/Shift}'));
    for (const key of ['{ArrowDown}', '{ArrowUp}', '{Enter}']) {
      await userEvent.keyboard(key);
    }
    expect(prevented).toEqual([]);
    await userEvent.keyboard('{Escape}');

    expect(reachedDocument).toEqual([
      'KeyC',
      'KeyV',
      'KeyX',
      'KeyA',
      'KeyZ',
      'KeyZ',
      'ArrowDown',
      'ArrowUp',
      'Enter',
      'Escape',
    ]);
    expect(openNewTab).not.toHaveBeenCalled();
    expect(activateTab).not.toHaveBeenCalled();
    expect(reopenClosedTab).not.toHaveBeenCalled();
  });
});

describe('EditorTabs number keys beside a focused agents panel or terminal', () => {
  beforeEach(() => {
    resetState();
    __resetPaneVisibilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
  });

  async function renderBesideSessionTabs() {
    const { EditorTabs } = await import('./EditorTabs');
    return renderWithI18n(
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
        <Button>Outside the panel</Button>
        <div
          ref={(element) => {
            if (element) markSessionTabsHost(element);
          }}
        >
          <Button>Agent chat</Button>
        </div>
      </TooltipProvider>,
    );
  }

  test('a number key jumps the editor tabs from outside the panel but not from inside it', async () => {
    await renderBesideSessionTabs();

    screen.getByRole('button', { name: 'Outside the panel' }).focus();
    await userEvent.keyboard(withPrimary('1'));
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/notes.md');

    activateTab.mockClear();
    screen.getByRole('button', { name: 'Agent chat' }).focus();
    await userEvent.keyboard(withPrimary('1'));
    await userEvent.keyboard(withPrimary('9'));
    expect(activateTab).not.toHaveBeenCalled();
    expect(activateNewTab).not.toHaveBeenCalled();
  });

  test('a number key inside the panel leaves a hidden editor hidden', async () => {
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    await renderBesideSessionTabs();

    screen.getByRole('button', { name: 'Agent chat' }).focus();
    await userEvent.keyboard(withPrimary('1'));

    expect(requests).toEqual([]);
  });

  test('holding the modifier inside the panel shows no editor tab numbers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderBesideSessionTabs();
    screen.getByRole('button', { name: 'Agent chat' }).focus();

    await userEvent.keyboard('{Meta>}');
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    await userEvent.keyboard('{/Meta}');
  });

  test('a hold that starts outside the panel shows no editor tab numbers once focus moves in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderBesideSessionTabs();
    screen.getByRole('button', { name: 'Outside the panel' }).focus();

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    act(() => screen.getByRole('button', { name: 'Agent chat' }).focus());
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    await userEvent.keyboard('{/Meta}');
  });

  test('editor tab numbers already showing leave when focus moves into the panel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderBesideSessionTabs();
    screen.getByRole('button', { name: 'Outside the panel' }).focus();

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryAllByTestId('editor-tab-shortcut-hint').length).toBeGreaterThan(0);

    act(() => screen.getByRole('button', { name: 'Agent chat' }).focus());

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    await userEvent.keyboard('{/Meta}');
  });
});

expectPageListDoublesToConform('usePageList');
