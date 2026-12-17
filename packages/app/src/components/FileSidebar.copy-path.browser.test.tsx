import { I18nProvider } from '@lingui/react';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';

const CONTENT_DIR = '/Users/sam/acme-handbook';
const DOC_TARGET = {
  kind: 'doc',
  target: 'guides/onboarding.md',
  documentPath: 'guides/onboarding.md',
} satisfies ResolvedNavigationTarget;

const rig = vi.hoisted(() => ({
  activeTarget: null as ResolvedNavigationTarget | null,
  menuAction: null as ((action: string) => void) | null,
}));

function PassThrough({ children, asChild: _asChild, ...props }: Record<string, unknown>) {
  return <div {...props}>{children as ReactNode}</div>;
}

vi.mock('@/components/FileTree', () => ({
  FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
    useEffect(() => {
      ref?.({
        collapseAll: () => {},
        expandAll: () => {},
        getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
        isCreationTargetCleared: () => false,
        startCreating: () => {},
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <div>Files</div>;
  },
}));
vi.mock('@/components/ConflictsSection', () => ({ ConflictsSection: () => null }));
vi.mock('@/components/SkillsSidebarSection', () => ({ SkillsSidebarSection: () => null }));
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
  useDocumentContext: () => ({ activePath: null, activeTarget: rig.activeTarget }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/Users/sam/acme-handbook', pathSeparator: '/' }),
}));

const { FileSidebar } = await import('./FileSidebar');
const { FileTargetMenuActionHandler } = await import('./FileTargetMenuActionHandler');

let bridgeWrites: string[] = [];
let bridgeRefuses = false;

beforeEach(() => {
  rig.activeTarget = DOC_TARGET;
  rig.menuAction = null;
  bridgeWrites = [];
  bridgeRefuses = false;
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      config: { projectPath: CONTENT_DIR, capabilities: { localFs: true } },
      project: { listRecent: async () => [{ path: '/Users/sam/acme-notes' }] },
      editor: { notifyViewMenuStateChanged: () => {} },
      shell: { showItemInFolder: async () => {} },
      clipboard: {
        writeText: async (text: string) => {
          if (bridgeRefuses) throw new Error('The system clipboard is unavailable');
          bridgeWrites.push(text);
        },
      },
      onMenuAction: (callback: (action: string) => void) => {
        rig.menuAction = callback;
        return () => {
          if (rig.menuAction === callback) rig.menuAction = null;
        };
      },
    },
  });
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
});

async function mount(surface: ReactNode) {
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>{surface}</TooltipProvider>
      <BaseToaster />
    </I18nProvider>,
  );
  await waitFor(() => expect(rig.menuAction).not.toBeNull());
}

const mountSidebar = () => mount(<FileSidebar />);
const mountEditorWindowMenuActions = () => mount(<FileTargetMenuActionHandler />);

function chooseFromDesktopMenu(action: 'copy-full-path' | 'copy-relative-path') {
  if (rig.menuAction === null) throw new Error('the sidebar is not listening to the desktop menu');
  rig.menuAction(action);
}

describe('the desktop menu copy actions in an editor window', () => {
  test('Copy Full Path copies through the desktop clipboard and the toast shows the path', async () => {
    await mountEditorWindowMenuActions();

    chooseFromDesktopMenu('copy-full-path');

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'success',
          title: 'Full path copied',
          description: `${CONTENT_DIR}/guides/onboarding.md`,
        },
      ]),
    );
    expect(bridgeWrites).toEqual([`${CONTENT_DIR}/guides/onboarding.md`]);
  });

  test('Copy Relative Path confirms with the same words as the file tree', async () => {
    await mountEditorWindowMenuActions();

    chooseFromDesktopMenu('copy-relative-path');

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Relative path copied', description: 'guides/onboarding.md' },
      ]),
    );
    expect(bridgeWrites).toEqual(['guides/onboarding.md']);
  });

  test('a refused copy says so in a red toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    bridgeRefuses = true;
    await mountEditorWindowMenuActions();

    chooseFromDesktopMenu('copy-full-path');

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't copy the full path", description: null },
      ]),
    );
  });

  test('Copy Relative Path with nothing selected says so and copies nothing', async () => {
    rig.activeTarget = null;
    await mountEditorWindowMenuActions();

    chooseFromDesktopMenu('copy-relative-path');

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: 'No file or folder selected', description: null },
      ]),
    );
    expect(bridgeWrites).toEqual([]);
  });
});

describe('the empty-space menu of the file sidebar', () => {
  test('Copy full path copies the brain folder and the toast shows it', async () => {
    await mountSidebar();

    await userEvent.click(screen.getByText('Files'), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy full path' }));

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Full path copied', description: CONTENT_DIR },
      ]),
    );
    expect(bridgeWrites).toEqual([CONTENT_DIR]);
  });
});

describe('the sidebar visibility options', () => {
  test('the Show group of the tree options menu offers hidden files, and nothing for config folders or markdown-only', async () => {
    const { Wrapper } = filesSettingsFixture();
    await mount(
      <Wrapper>
        <FileSidebar />
      </Wrapper>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Tree view options' }));
    const show = await screen.findByRole('group', { name: 'Show' });

    expect(
      [...show.querySelectorAll('[role="menuitemcheckbox"]')].map((item) => item.textContent),
    ).toEqual(['Hidden files']);
  });

  test('the empty-space menu offers hidden files, and nothing for config folders or markdown-only', async () => {
    const { Wrapper } = filesSettingsFixture();
    await mount(
      <Wrapper>
        <FileSidebar />
      </Wrapper>,
    );

    await userEvent.click(screen.getByText('Files'), { button: 'right' });
    await screen.findByRole('menuitem', { name: 'Copy full path' });

    expect(screen.getAllByRole('menuitemcheckbox').map((item) => item.textContent)).toEqual([
      'Show hidden files',
    ]);
  });
});
