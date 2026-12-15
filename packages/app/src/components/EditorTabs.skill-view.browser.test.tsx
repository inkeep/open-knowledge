import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SKILL_DOC = '.agents/skills/ask-matt/SKILL.md';
const REFERENCE_DOC = '.agents/skills/ask-matt/references/notes.md';
const SKILL = {
  scope: 'project',
  name: 'ask-matt',
  path: '.agents/skills/ask-matt/SKILL.md',
  hosts: ['agents'],
  installed: true,
  managed: false,
};

const rig = vi.hoisted(() => ({ tabs: [] as string[], managed: false }));

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/handbook', pathSeparator: '/' }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  buildBrainScopedHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: vi.fn() }),
}));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'ready', data: [{ ...SKILL, managed: rig.managed }] }),
}));
vi.mock('@/hooks/use-conflicts', () => ({ useDocConflict: () => null }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({ pageMeta: new Map(), pages: new Set([SKILL_DOC, REFERENCE_DOC]) }),
}));
vi.mock('@/components/skill-actions', () => ({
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
}));
vi.mock('@/editor/DocumentContext', () => {
  const noop = () => {};
  const pane = () => ({
    id: 'pane-a',
    openTabs: rig.tabs,
    pinnedTabIds: [],
    previewTabId: null,
    activeTabId: rig.tabs[0] ?? null,
    newTabIds: [],
    activeNewTabId: null,
    activeTarget: null,
    size: 100,
  });
  return {
    isBlobRunnerNewTabId: () => false,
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

beforeEach(() => {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  publishStudioDocNames(new Set());
  setBrowserBrainId(null);
  rig.managed = false;
});

async function openTabMenu(tabs: string[], tabName: string) {
  rig.tabs = tabs;
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(
    <TooltipProvider>
      <EditorTabs paneId="pane-a" />
    </TooltipProvider>,
  );
  const tab = screen
    .getAllByRole('button', { name: tabName })
    .find((element) => element.tagName === 'BUTTON' && !element.hasAttribute('data-sortable-id'));
  if (tab === undefined) throw new Error(`no tab named ${tabName}`);
  await userEvent.click(tab, { button: 'right' });
  return screen.findByRole('menu');
}

const FILE_ACTIONS = [/^Duplicate/, /^Rename/, /^(Delete|Move to trash)$/, /^Copy link$/];

describe("a skill's SKILL.md tab", () => {
  test('in the Studio view is labelled with the skill and offers the skill menu', async () => {
    publishStudioDocNames(new Set([SKILL_DOC]));

    const menu = await openTabMenu([SKILL_DOC], 'ask-matt');

    expect(within(menu).getByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeTruthy();
    for (const name of FILE_ACTIONS)
      expect(within(menu).queryByRole('menuitem', { name })).toBeNull();
  });

  test('in the Studio view of a skill OpenKnowledge manages offers no skill menu', async () => {
    rig.managed = true;
    publishStudioDocNames(new Set([SKILL_DOC]));

    const menu = await openTabMenu([SKILL_DOC], 'ask-matt');

    expect(within(menu).getAllByRole('menuitem', { name: /^Close/ }).length).toBeGreaterThan(0);
    expect(within(menu).queryByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeNull();
  });

  test('in the plain view is labelled as the file and offers every file action', async () => {
    const menu = await openTabMenu([SKILL_DOC], '.agents/skills/ask-matt/SKILL.md');

    for (const name of FILE_ACTIONS)
      expect(await within(menu).findByRole('menuitem', { name })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeNull();
  });
});

describe("a skill's reference file tab", () => {
  test('offers every file action', async () => {
    const menu = await openTabMenu([REFERENCE_DOC], '.agents/skills/ask-matt/references/notes.md');

    for (const name of FILE_ACTIONS)
      expect(await within(menu).findByRole('menuitem', { name })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /^Rename skill file/ })).toBeNull();
  });
});
