import { DndContext, KeyboardSensor, useSensor, useSensors } from '@dnd-kit/core';
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TAB_KEYBOARD_DRAG_CODES } from './editor-tabs-chrome';

const SKILL = {
  scope: 'project',
  name: 'ask-matt',
  path: '.agents/skills/ask-matt/SKILL.md',
  hosts: ['agents'],
  installed: true,
  managed: false,
};

const rig = vi.hoisted(() => ({
  tabs: [] as string[],
  managed: false,
  closeCalls: [] as string[],
  unpinCalls: [] as string[],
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
  useSkills: () => ({ status: 'ready', data: [{ ...SKILL, managed: rig.managed }] }),
}));
vi.mock('@/hooks/use-conflicts', () => ({
  ConflictsProvider: ({ children }: { children: ReactNode }) => children,
  readCloudConflict: () => null,
  useConflicts: () => ({ conflicts: [] }),
  useDocConflict: () => null,
}));
vi.mock('@/components/PageListContext', () => ({
  PageListProvider: ({ children }: { children: ReactNode }) => children,
  usePageList: () => pageListDouble({ pageMeta: new Map() }),
  useOptionalPageList: () => pageListDouble({ pageMeta: new Map() }),
}));
vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    SkillContextMenuItems: ({ skill }: { skill: { name: string } }) => (
      <div role="menuitem" tabIndex={-1}>
        Delete skill {skill.name}
      </div>
    ),
    SkillFileContextMenuItems: ({ filePath }: { filePath: string }) => (
      <div role="menuitem" tabIndex={-1}>
        Rename skill file {filePath}
      </div>
    ),
    useSkillActions: () => ({ dialogs: null }),
  };
});
vi.mock('@/editor/DocumentContext', () => {
  const noop = () => {};
  const pane = () => ({
    id: 'pane-a',
    openTabs: rig.tabs,
    pinnedTabIds: ['docs/team/readme.md'],
    previewTabId: null,
    activeTabId: rig.tabs[0] ?? null,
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
      activeDocName: rig.tabs[0] ?? null,
      activeTabId: rig.tabs[0] ?? null,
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
      closeTabInPane: (_paneId: string, tabId: string) => rig.closeCalls.push(tabId),
      closeTabsInPane: noop,
      moveTabToNewPane: () => null,
      openNewTabInPane: noop,
      pinTabInPane: noop,
      promoteTabInPane: noop,
      unpinTabInPane: (_paneId: string, tabId: string) => rig.unpinCalls.push(tabId),
      reopenClosedTab: noop,
      reorderTabs: noop,
    }),
  };
});

const { EditorTabs } = await import('./EditorTabs');

beforeEach(() => {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  publishStudioDocNames(new Set());
  setBrowserBrainId(null);
  rig.managed = false;
  rig.closeCalls = [];
  rig.unpinCalls = [];
});

function KeyboardDndTabs() {
  const sensors = useSensors(
    useSensor(KeyboardSensor, {
      keyboardCodes: TAB_KEYBOARD_DRAG_CODES,
    }),
  );
  return (
    <DndContext
      accessibility={{
        announcements: {
          onDragStart: () => 'tab picked up',
          onDragCancel: () => 'tab cancelled',
          onDragEnd: () => 'tab dropped',
          onDragOver: () => 'tab moved',
        },
      }}
      sensors={sensors}
    >
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
      </TooltipProvider>
    </DndContext>
  );
}

function renderKeyboardTabs() {
  rig.tabs = ['docs/team/notes.md', 'docs/team/readme.md'];
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(<KeyboardDndTabs />);
}

describe('editor tab keyboard controls', () => {
  test('Space on a focused Close button closes its tab', async () => {
    renderKeyboardTabs();
    screen.getByRole('button', { name: 'Close docs/team/notes.md' }).focus();
    await userEvent.keyboard('{Space}');
    expect(rig.closeCalls).toEqual(['docs/team/notes.md']);
  });

  test('Enter on a focused Close button still closes its tab', async () => {
    renderKeyboardTabs();
    screen.getByRole('button', { name: 'Close docs/team/notes.md' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(rig.closeCalls).toEqual(['docs/team/notes.md']);
  });

  test('Space on a focused Unpin button unpins its tab', async () => {
    renderKeyboardTabs();
    screen.getByRole('button', { name: 'Unpin docs/team/readme.md' }).focus();
    await userEvent.keyboard('{Space}');
    expect(rig.unpinCalls).toEqual(['docs/team/readme.md']);
  });

  test('Enter on a focused Unpin button still unpins its tab', async () => {
    renderKeyboardTabs();
    screen.getByRole('button', { name: 'Unpin docs/team/readme.md' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(rig.unpinCalls).toEqual(['docs/team/readme.md']);
  });

  test('Space on the tab starts reorder and Escape cancels with announcements', async () => {
    renderKeyboardTabs();
    const tab = document.querySelector<HTMLElement>(
      '[data-editor-tab-sortable][data-editor-tab-id="docs/team/notes.md"]',
    );
    if (!tab) throw new Error('Expected sortable editor tab');
    tab.focus();
    await userEvent.keyboard('{Space}');
    await expect
      .poll(() => document.querySelector('[aria-live="assertive"]')?.textContent)
      .toContain('tab moved');
    await userEvent.keyboard('{Escape}');
    await expect
      .poll(() => document.querySelector('[aria-live="assertive"]')?.textContent)
      .toContain('tab cancelled');
  });
});
