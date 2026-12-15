import { cleanup, screen } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { subscribeToCreateUntitledFile } from '@/lib/create-file-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const rig = vi.hoisted(() => ({ blankTabsOpened: 0 }));

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/handbook', pathSeparator: '/' }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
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
  useDocConflict: () => null,
}));
vi.mock('@/components/PageListContext', () => ({
  PageListProvider: ({ children }: { children: ReactNode }) => children,
  usePageList: () => pageListDouble({ pageMeta: new Map() }),
  useOptionalPageList: () => pageListDouble({ pageMeta: new Map() }),
}));
vi.mock('@/editor/DocumentContext', () => {
  const noop = () => {};
  const tabs = ['docs/team/notes.md'];
  const pane = {
    id: 'pane-a',
    openTabs: tabs,
    pinnedTabIds: [],
    previewTabId: null,
    activeTabId: tabs[0],
    newTabIds: [],
    activeNewTabId: null,
    activeTarget: null,
    size: 100,
  };
  return {
    isBlobRunnerNewTabId: () => false,
    DocumentProvider: ({ children }: { children: ReactNode }) => children,
    useOpenBlobRunner: () => false,
    useOptionalDocumentContext: () => null,
    useDocumentTransition: () => ({ pending: false }),
    useDocumentContext: () => ({
      activeDocName: tabs[0],
      activeTabId: tabs[0],
      openTabs: tabs,
      visibleTabIds: tabs,
      visibleTabIdsByPane: new Map([['pane-a', tabs]]),
      focusedPaneId: 'pane-a',
      panes: [pane],
      pinnedTabIds: [],
      newTabIds: [],
      activateTabInPane: noop,
      activateNewTabInPane: noop,
      closeNewTabInPane: noop,
      closeTabInPane: noop,
      closeTabsInPane: noop,
      moveTabToNewPane: () => null,
      openNewTabInPane: () => {
        rig.blankTabsOpened += 1;
      },
      pinTabInPane: noop,
      promoteTabInPane: noop,
      unpinTabInPane: noop,
      reopenClosedTab: noop,
      reorderTabs: noop,
    }),
  };
});

const { EditorTabs } = await import('./EditorTabs');

function serveCloudBrainWithoutLocalFilesOrAgentChats(role: 'editor' | 'viewer') {
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({
    brainCapabilities: { localFs: false, localGit: false },
    agentThreads: false,
  });
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
}

function renderTabs() {
  renderWithI18n(
    <TooltipProvider>
      <EditorTabs paneId="pane-a" />
    </TooltipProvider>,
  );
}

const newTabShortcut = isMacOS() ? '{Meta>}t{/Meta}' : '{Control>}t{/Control}';

beforeEach(() => {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  setBrowserBrainId(null);
  rig.blankTabsOpened = 0;
});

describe('New tab on a Cloud brain without local files or agent chats', () => {
  test.each([
    ['the New tab button', () => userEvent.click(screen.getByRole('button', { name: 'New tab' }))],
    ['the new tab shortcut', () => userEvent.keyboard(newTabShortcut)],
  ])('an editor who uses %s gets a new file instead of an empty tab', async (_, openTab) => {
    serveCloudBrainWithoutLocalFilesOrAgentChats('editor');
    const created = vi.fn();
    onTestFinished(subscribeToCreateUntitledFile(created));
    renderTabs();

    await openTab();

    expect(created.mock.calls).toEqual([[{ paneId: 'pane-a' }]]);
    expect(rig.blankTabsOpened).toBe(0);
  });

  test('a viewer has no New tab button, and the shortcut opens nothing', async () => {
    serveCloudBrainWithoutLocalFilesOrAgentChats('viewer');
    const created = vi.fn();
    onTestFinished(subscribeToCreateUntitledFile(created));
    renderTabs();

    expect(await screen.findByText('notes')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New tab' })).toBeNull();
    await userEvent.keyboard(newTabShortcut);

    expect(rig.blankTabsOpened).toBe(0);
    expect(created).not.toHaveBeenCalled();
  });

  test('an editor keeps the New tab button while an app update is required', () => {
    serveCloudBrainWithoutLocalFilesOrAgentChats('editor');
    onTestFinished(resetAppUpdateRequiredForTests);
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
    renderTabs();

    expect(screen.getByRole('button', { name: 'New tab' })).toBeTruthy();
  });
});
