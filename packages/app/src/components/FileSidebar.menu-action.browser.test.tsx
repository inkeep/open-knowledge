import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  createSettingsService,
  DEVICE_BRAIN_SETTINGS,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { getViewMenuState, useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { HiddenFilesMenuState } from '@/settings/root/HiddenFilesMenuState';

const toasts = vi.hoisted(() => ({ shown: [] as import('@/lib/toast').Notice[] }));
const treeCalls = vi.hoisted(() => ({ expandAll: vi.fn() }));

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        toasts.shown.push(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

function PassThrough({ children, asChild: _asChild, ...props }: Record<string, unknown>) {
  return <div {...props}>{children as ReactNode}</div>;
}

vi.mock('@/components/FileTree', () => ({
  FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
    useEffect(() => {
      ref?.({
        collapseAll: () => {},
        expandAll: treeCalls.expandAll,
        getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
        isCreationTargetCleared: () => false,
        startCreating: () => {},
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <div data-testid="file-tree" />;
  },
}));
vi.mock('@/components/ConflictsSection', () => ({ ConflictsSection: () => null }));
vi.mock('@/components/SkillsSidebarSection', () => ({ SkillsSidebarSection: () => null }));
vi.mock(import('@/hooks/use-skills'), async (load) => ({
  ...(await load()),
  useSkills: () => ({
    status: 'ready',
    data: [],
    generation: 0,
    machineError: null,
    machinePending: false,
    refresh: () => {},
  }),
}));
vi.mock('@/components/ui/base-sidebar', () => ({
  Sidebar: PassThrough,
  SidebarContent: PassThrough,
  SidebarFooter: PassThrough,
  SidebarHeader: PassThrough,
  SidebarMenu: PassThrough,
  SidebarMenuItem: PassThrough,
  SidebarGroup: PassThrough,
  SidebarGroupContent: PassThrough,
  SidebarGroupLabel: PassThrough,
}));
vi.mock('@/components/FileSidebarProvider', () => ({
  FILE_SIDEBAR_ID: 'app-file-sidebar',
  FileSidebarFrame: ({ children }: { children?: import('react').ReactNode }) => children,
  FileSidebarRail: () => null,
  useFileSidebar: () => ({ state: 'expanded', toggleSidebar: () => {} }),
}));
vi.mock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => ({ docContext: null, docPath: '', folderRelativePath: '' }),
  buildHandoffInput: () => ({ docContext: null, docPath: '', projectDir: '' }),
  buildBrainScopedHandoffInput: () => ({ docContext: null, docPath: '', projectDir: '' }),
  openInstallUrl: async () => {},
  startAgentThreadForInput: () => {},
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('@/lib/use-brain', () => ({ useBrain: () => null }));

const { FileSidebar } = await import('./FileSidebar');

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  toasts.shown = [];
  treeCalls.expandAll.mockClear();
  const brainId = parseDeviceBrainId(LOCAL_BRAIN);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
});

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('FileSidebar menu-action runtime routing', () => {
  test('the View command toggles the hidden-files setting in both directions', async () => {
    const { Wrapper, reader } = filesSettingsFixture();
    render(
      <I18nProvider i18n={i18n}>
        <Wrapper>
          <HiddenFilesMenuState hasTree />
          <TooltipProvider>
            <FileSidebar />
          </TooltipProvider>
        </Wrapper>
      </I18nProvider>,
    );
    await screen.findByTestId('file-tree');

    await vi.waitFor(() => expect(getViewMenuState().canChangeShowHiddenFiles).toBe(true));
    act(() => emitLocalMenuAction('toggle-show-hidden-files'));

    await vi.waitFor(async () =>
      expect((await reader.read()).settings['files.showHidden']?.value).toBe(true),
    );
    await vi.waitFor(() => expect(getViewMenuState().showHiddenFiles).toBe(true));
    act(() => emitLocalMenuAction('toggle-show-hidden-files'));
    await vi.waitFor(async () =>
      expect((await reader.read()).settings['files.showHidden']?.value).toBe(false),
    );
    expect(toasts.shown).toEqual([]);
  });
});

function WithheldEditorMenu({ withheld }: { readonly withheld: boolean }) {
  useWithholdEditorMenu(withheld);
  return null;
}

test('a File menu command reaches the file tree, except while a surface over the editor holds its menu', async () => {
  const { Wrapper } = filesSettingsFixture();
  const sidebar = (withheld: boolean) => (
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <WithheldEditorMenu withheld={withheld} />
        <TooltipProvider>
          <FileSidebar />
        </TooltipProvider>
      </Wrapper>
    </I18nProvider>
  );
  const view = render(sidebar(false));
  await screen.findByTestId('file-tree');

  act(() => emitLocalMenuAction('expand-all-tree'));
  expect(treeCalls.expandAll).toHaveBeenCalledTimes(1);

  view.rerender(sidebar(true));
  act(() => emitLocalMenuAction('expand-all-tree'));
  expect(treeCalls.expandAll).toHaveBeenCalledTimes(1);
});

async function openReportingWindow({ Wrapper }: ReturnType<typeof filesSettingsFixture>) {
  const reported = vi.fn();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { editor: { notifyViewMenuStateChanged: reported } },
  });
  onTestFinished(() => Reflect.deleteProperty(window, 'okDesktop'));
  render(
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <HiddenFilesMenuState hasTree />
      </Wrapper>
    </I18nProvider>,
  );
  await vi.waitFor(() =>
    expect(reported).toHaveBeenLastCalledWith({
      showHiddenFiles: false,
      canChangeShowHiddenFiles: true,
    }),
  );
  return reported;
}

test('a View command reports the checked value again when the pending choice is saved', async () => {
  const fixture = filesSettingsFixture();
  const reported = await openReportingWindow(fixture);
  const applied = await fixture.reader.change({ set: { 'files.showHidden': true } }, false);
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  fixture.endpoint.answerLocal('device.brains.settings.update', async () => {
    await release.promise;
    return applied;
  });
  act(() => emitLocalMenuAction('toggle-show-hidden-files'));
  const checked = { showHiddenFiles: true, canChangeShowHiddenFiles: true };
  await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(checked));
  reported.mockClear();
  release.resolve();
  await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(checked));
});

test('a refused View command reports the value still in effect and names the setting that was not saved', async () => {
  const fixture = filesSettingsFixture();
  const patch = Promise.withResolvers<Response>();
  onTestFinished(() => patch.resolve(Response.error()));
  fixture.endpoint.answerLocal('device.brains.settings.update', () => patch.promise);
  const reported = await openReportingWindow(fixture);
  act(() => emitLocalMenuAction('toggle-show-hidden-files'));
  await vi.waitFor(() =>
    expect(reported).toHaveBeenLastCalledWith({
      showHiddenFiles: true,
      canChangeShowHiddenFiles: true,
    }),
  );
  patch.resolve(
    Response.json(
      {
        defined: true,
        code: 'SETTINGS_UNREADABLE',
        message: 'Settings file cannot be read.',
      },
      { status: 409 },
    ),
  );
  await vi.waitFor(() =>
    expect(toasts.shown).toContainEqual(
      expect.objectContaining({ title: 'Not saved', tone: 'error', description: 'Hidden files' }),
    ),
  );
  await vi.waitFor(() =>
    expect(reported).toHaveBeenLastCalledWith({
      showHiddenFiles: false,
      canChangeShowHiddenFiles: true,
    }),
  );
});

test('a settings file that cannot be read at any known place asks to fix or delete the file', async () => {
  const file = '/Users/someone/.openknowledge/brains/settings.yml';
  const unreadable: UnreadableSettings = {
    message: 'unreadable file',
    file,
    line: null,
    column: null,
  };
  const settings = createSettingsService({
    settings: DEVICE_BRAIN_SETTINGS,
    store: {
      load: async () => ({ kind: 'unreadable', unreadable }),
      apply: async () => ({ kind: 'unreadable', unreadable }),
    },
  });
  const { Wrapper, endpoint } = filesSettingsFixture();
  endpoint.answerLocal('device.brains.settings.get', () => settings.read({ canChange: true }));
  render(
    <I18nProvider i18n={i18n}>
      <Wrapper>
        <TooltipProvider>
          <FileSidebar />
        </TooltipProvider>
      </Wrapper>
    </I18nProvider>,
  );

  expect(
    await screen.findAllByText(`The defaults are in effect. Fix or delete ${file}.`),
  ).not.toHaveLength(0);
  expect(screen.queryByText(/Fix line/)).toBeNull();
});
