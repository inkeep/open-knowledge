import { DndContext, KeyboardSensor, useSensor, useSensors } from '@dnd-kit/core';
import { cleanup, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { assetTabId, folderTabId, skillFileTabId } from '@/editor/editor-tabs';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TAB_KEYBOARD_DRAG_CODES } from './editor-tabs-chrome';

const rig = vi.hoisted(() => ({
  tabs: [] as string[],
  activeTabId: null as string | null,
  pageMeta: new Map<string, { docExt?: string }>(),
  conflicted: new Set<string>(),
}));

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/handbook', pathSeparator: '/' }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildAskHandoffInput: () => null,
  buildComposerHandoffInput: () => null,
  buildCreateHandoffInput: () => null,
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  buildBrainScopedHandoffInput: () => null,
  buildSelectionHandoffInput: () => null,
  buildSelectionOrDocHandoffInput: () => null,
  buildSkillHandoffInput: () => null,
  composeTerminalLaunchPrompt: () => '',
  defaultHandoffDispatchDeps: () => ({}),
  getDisplayNameDefault: () => '',
  openInstallUrl: vi.fn(),
  startAgentThreadForInput: vi.fn(),
  runHandoffDispatch: vi.fn(),
  threadTitleHintFromInput: () => null,
  useHandoffDispatch: () => ({ dispatch: vi.fn() }),
}));
vi.mock('@/hooks/use-skills', () => ({
  isSkillsListCurrent: () => true,
  whenSkillsListContains: () => undefined,
  whenSkillsListShows: () => undefined,
  useSkills: () => ({ status: 'ready', data: [] }),
}));
vi.mock('@/hooks/use-conflicts', () => ({
  ConflictsProvider: ({ children }: { children: ReactNode }) => children,
  readCloudConflict: () => null,
  useConflicts: () => ({ conflicts: [] }),
  useDocConflict: (documentPath: string | null) =>
    documentPath !== null && rig.conflicted.has(documentPath)
      ? { file: `${documentPath}.md`, detectedAt: 't0', conflict: 'merge-native', documentPath }
      : null,
}));
vi.mock('@/components/PageListContext', () => ({
  PageListProvider: ({ children }: { children: ReactNode }) => children,
  usePageList: () => pageListDouble({ pageMeta: rig.pageMeta }),
  useOptionalPageList: () => pageListDouble({ pageMeta: rig.pageMeta }),
}));
vi.mock('@/editor/DocumentContext', () => {
  const noop = () => {};
  const pane = () => ({
    id: 'pane-a',
    openTabs: rig.tabs,
    pinnedTabIds: [],
    previewTabId: null,
    activeTabId: rig.activeTabId,
    newTabIds: [],
    activeNewTabId: null,
    activeTarget: null,
    size: 100,
  });
  return {
    isBlobRunnerNewTabId: () => false,
    DocumentProvider: ({ children }: { children: ReactNode }) => children,
    useOpenBlobRunner: () => false,
    useOptionalDocumentContext: () => null,
    useDocumentTransition: () => ({ pending: false }),
    useDocumentContext: () => ({
      activePath: rig.activeTabId,
      activeTabId: rig.activeTabId,
      openTabs: rig.tabs,
      visibleTabIds: rig.tabs,
      visibleTabIdsByPane: new Map([['pane-a', rig.tabs]]),
      focusedPaneId: 'pane-a',
      panes: [pane()],
      pinnedTabIds: [],
      newTabIds: [],
      activateTabInPane: noop,
      activateNewTabInPane: noop,
      closeNewTabInPane: noop,
      closeTabInPane: noop,
      closeTabsInPane: noop,
      moveTabToNewPane: () => null,
      openNewTabInPane: noop,
      pinTabInPane: noop,
      promoteTabInPane: noop,
      unpinTabInPane: noop,
      reopenClosedTab: noop,
      reorderTabs: noop,
    }),
  };
});

const { EditorTabs } = await import('./EditorTabs');

const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

beforeEach(() => {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  rig.tabs = [];
  rig.activeTabId = null;
  rig.pageMeta = new Map();
  rig.conflicted = new Set();
});

function Tabs() {
  const sensors = useSensors(useSensor(KeyboardSensor, { keyboardCodes: TAB_KEYBOARD_DRAG_CODES }));
  return (
    <DndContext sensors={sensors}>
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
      </TooltipProvider>
      <div data-testid="away" style={{ height: 40 }} />
    </DndContext>
  );
}

function renderTabs(tabs: string[], pageMeta: [string, { docExt?: string }][] = []) {
  rig.tabs = tabs;
  rig.activeTabId = tabs[0] ?? null;
  rig.pageMeta = new Map(pageMeta);
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(<Tabs />);
}

function tabButton(name: string): HTMLButtonElement {
  const button = screen
    .getAllByRole('button', { name })
    .find((element) => element.tagName === 'BUTTON' && !element.hasAttribute('data-sortable-id'));
  if (!(button instanceof HTMLButtonElement)) throw new Error(`no tab button named ${name}`);
  return button;
}

function openTooltipText(): string | null {
  const popup = document.querySelector('[data-slot="tooltip-content"]:not([data-closed])');
  return popup?.textContent ?? null;
}

describe('editor tab path tooltips', () => {
  test('a same-name tab discloses its full path even when only the last folder is needed', async () => {
    renderTabs(['docs/team/notes.md', 'docs/personal/notes.md']);
    const markdownTab = tabButton('docs/team/notes.md');
    expect(markdownTab.textContent).toBe('notes team');
    expect(markdownTab.getAttribute('title')).toBeNull();

    await userEvent.hover(markdownTab);

    await expect.poll(openTooltipText).toBe('docs/team/notes.md');
  });

  test.each([
    ['folder', folderTabId('docs/team'), 'docs/team/'],
    ['asset', assetTabId('images/cat.png'), 'images/cat.png'],
    [
      'skill file',
      skillFileTabId({ scope: 'global', name: 'release', path: 'references/notes.md' }),
      'references/notes.md',
    ],
  ])('hovering a %s tab discloses its full path', async (_kind, tabId, expectedPath) => {
    renderTabs(['docs/team/spec.mdx', tabId]);
    const tab = tabButton(expectedPath);
    expect(tab.textContent).toBe(expectedPath);
    expect(tab.getAttribute('title')).toBeNull();

    await userEvent.hover(tab);

    await expect.poll(openTooltipText).toBe(expectedPath);
  });

  test('a tab clips the folder hint before clipping the page name', async () => {
    const folder = 'an-extraordinarily-long-folder-name';
    const name = 'Team notes';
    const longName = 'A page name much wider than the widest tab can display';
    await commands.parkPointerOutsideViewport();
    renderTabs([`${folder}/${name}.md`, `personal/${name}.md`, `${folder}/${longName}.md`]);
    await document.fonts.ready;

    const tab = tabButton(`${folder}/${name}.md`);
    const title = within(tab).getByText(name, { exact: true });
    const hint = within(tab).getByText(folder, { exact: true });
    const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(tab);
    const titleAndHintWidth =
      tab.clientWidth - Number.parseFloat(paddingInlineStart) - Number.parseFloat(paddingInlineEnd);
    expect(titleAndHintWidth).toBeGreaterThanOrEqual(title.scrollWidth);
    expect(hint.scrollWidth).toBeGreaterThan(hint.clientWidth);
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);

    const longTitle = within(tabButton(`${folder}/${longName}.md`)).getByText(longName);
    expect(longTitle.scrollWidth).toBeGreaterThan(longTitle.clientWidth);
  });

  test('a doc at the content root still discloses its name on hover', async () => {
    renderTabs(['readme.txt'], [['readme.txt', { docExt: '' }]]);
    const rootTab = tabButton('readme.txt');
    expect(rootTab.textContent).toBe('readme.txt');
    expect(rootTab.getAttribute('title')).toBeNull();

    await userEvent.hover(rootTab);

    await expect.poll(openTooltipText).toBe('readme.txt');
  });

  test('a name with a bidi override shows escaped on document, folder and asset tabs and on hover', async () => {
    const documentPath = `docs/inv${RLO}fdp.md`;
    renderTabs(
      [documentPath, folderTabId(`dir${RLO}x`), assetTabId(`img/a${RLO}gnp.exe`)],
      [[documentPath, { docExt: '.md' }]],
    );

    const docTab = tabButton(`docs/inv${SHOWN_RLO}fdp.md`);
    expect(docTab.textContent).toBe(`inv${SHOWN_RLO}fdp`);
    expect(tabButton(`dir${SHOWN_RLO}x/`).textContent).toBe(`dir${SHOWN_RLO}x/`);
    expect(tabButton(`img/a${SHOWN_RLO}gnp.exe`).textContent).toBe(`img/a${SHOWN_RLO}gnp.exe`);
    expect(document.body.textContent).not.toContain(RLO);

    await userEvent.hover(docTab);

    await expect.poll(openTooltipText).toBe(`docs/inv${SHOWN_RLO}fdp.md`);
  });

  test('a conflicted tab discloses its path and its conflict on hover', async () => {
    rig.conflicted.add('docs/team/notes.md');
    renderTabs(
      ['docs/team/spec.mdx', 'docs/team/notes.md'],
      [['docs/team/notes.md', { docExt: '.md' }]],
    );
    const conflictedTab = tabButton('docs/team/notes.md (conflict)');
    expect(conflictedTab.getAttribute('title')).toBeNull();

    await userEvent.hover(conflictedTab);

    await expect.poll(openTooltipText).toBe('docs/team/notes.md (conflict)');
  });

  test('a reorder drag suppresses the path tooltip instead of stranding it over the strip', async () => {
    renderTabs(
      ['docs/team/notes.md', 'docs/team/spec.mdx'],
      [['docs/team/notes.md', { docExt: '.md' }]],
    );
    await userEvent.hover(tabButton('docs/team/notes.md'));
    await expect.poll(openTooltipText).toBe('docs/team/notes.md');
    await userEvent.hover(screen.getByTestId('away'));
    await expect.poll(openTooltipText).toBeNull();

    const sortable = document.querySelector<HTMLElement>(
      '[data-editor-tab-sortable][data-editor-tab-id="docs/team/notes.md"]',
    );
    if (sortable === null) throw new Error('Expected sortable editor tab');
    sortable.focus();
    await userEvent.keyboard('{Space}');
    await expect
      .poll(() => tabButton('docs/team/notes.md').getAttribute('data-slot'))
      .not.toBe('tooltip-trigger');
    const markdownTab = tabButton('docs/team/notes.md');

    await userEvent.hover(markdownTab);
    await userEvent.hover(markdownTab, { position: { x: 4, y: 4 } });

    expect(openTooltipText()).toBeNull();
    expect(markdownTab.getAttribute('title')).toBeNull();
    await userEvent.keyboard('{Escape}');
  });
});
