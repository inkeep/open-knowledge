import { I18nProvider } from '@lingui/react';
import { createMemoryHistory } from '@tanstack/react-router';
import { cleanup, screen } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { holdDesktopWindowRouter } from '@/cloud-web/desktop-window/window-router';
import { createShellRouter } from '@/cloud-web/router';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { clients } from '@/lib/data/clients/installed-clients';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { render } from '@/test-utils/render-with-queries.test-helper';
import { expectVisualClassTokens } from '@/test-utils/visual-contract';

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
    return <div>Project tree</div>;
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
  FileSidebarRail: ({ enableToggle }: { enableToggle?: boolean }) => (
    <div data-enable-toggle={String(enableToggle)} data-testid="sidebar-rail" />
  ),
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
  useDocumentContext: () => ({
    activePath: 'guides/onboarding',
    activeTarget: { kind: 'doc', target: 'guides/onboarding', documentPath: 'guides/onboarding' },
  }),
  isBlobRunnerNewTabId: () => false,
}));

const { FileSidebar } = await import('./FileSidebar');

beforeEach(() => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      editor: { notifyViewMenuStateChanged: () => {} },
      shell: { showItemInFolder: async () => {} },
      onMenuAction: () => () => {},
    },
  });
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
});

function mountSidebar() {
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <FileSidebar />
      </TooltipProvider>
      <BaseToaster />
    </I18nProvider>,
  );
}

describe('the file sidebar in a desktop window', () => {
  test('in an expanded Electron window the file list toolbar opts out of window dragging', async () => {
    mountSidebar();

    const toolbar = await screen.findByTestId('sidebar-toolbar');
    expectVisualClassTokens(toolbar.className, ['[&>*]:[-webkit-app-region:no-drag]']);
    expect(screen.getByTestId('sidebar-rail').getAttribute('data-enable-toggle')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Forward' })).toBeNull();
  });

  test('empty-space Reveal of a missing synced folder offers Folder sync settings and opens nothing', async () => {
    const sidebarBridge = window.okDesktop;
    const showItemInFolder = vi.fn(async (_path: string) => {});
    const brainPath = '/team/field-notes';
    switchBrainScope({ brainPath });
    const cloud = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    onTestFinished(cloud.uninstall);
    cloud.answerSyncedReveal({ ok: false, reason: 'folder-missing' });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        ...sidebarBridge,
        ...window.okDesktop,
        windowKind: 'main',
        shell: { ...window.okDesktop?.shell, showItemInFolder },
      },
    });
    const history = createMemoryHistory({ initialEntries: [`${brainPath}/`] });
    onTestFinished(() => history.destroy());
    holdDesktopWindowRouter(createShellRouter({ clients: clients(), history, windowKind: 'main' }));
    mountSidebar();

    await userEvent.click(screen.getByText('Project tree'), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

    const notice = await screen.findByText('Folder not found. Locate it in Folder sync settings.');
    expect(notice).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Open settings' })).toBeTruthy();
    expect(cloud.syncedReveals).toEqual([{ kind: 'root' }]);
    expect(cloud.syncedOpens).toEqual([]);
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});
