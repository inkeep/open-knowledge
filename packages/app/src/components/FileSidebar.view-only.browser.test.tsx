import { I18nProvider } from '@lingui/react';
import { cleanup, screen } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { i18n } from '@/lib/i18n';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { render } from '@/test-utils/render-with-queries.test-helper';

const tree = vi.hoisted(() => ({ startCreating: vi.fn() }));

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
        startCreating: tree.startCreating,
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <div>Project tree</div>;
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
  useDocumentContext: () => ({
    activePath: 'guides/onboarding',
    activeTarget: { kind: 'doc', target: 'guides/onboarding', documentPath: 'guides/onboarding' },
  }),
  isBlobRunnerNewTabId: () => false,
}));

const { FileSidebar } = await import('./FileSidebar');

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  tree.startCreating.mockClear();
});

function mountAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <FileSidebar />
      </TooltipProvider>
    </I18nProvider>,
  );
}

describe('the Files toolbar for each brain role', () => {
  test('a Brain Viewer is offered no way to create a file or a folder', async () => {
    mountAs('viewer');

    expect(await screen.findByText('Project tree')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^New file/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^New folder/ })).toBeNull();
  });

  test('a Brain Editor can start a new file and a new folder', async () => {
    mountAs('editor');

    expect(await screen.findByRole('button', { name: /^New file/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^New folder/ })).toBeTruthy();
  });
});

describe('new-file and new-folder shortcuts and menu actions for each brain role', () => {
  function chooseNewFileAndFolder() {
    emitLocalMenuAction('new-doc');
    emitLocalMenuAction('new-folder');
  }

  test('do nothing for a Brain Viewer', async () => {
    mountAs('viewer');
    expect(await screen.findByText('Project tree')).toBeTruthy();

    chooseNewFileAndFolder();

    expect(tree.startCreating).not.toHaveBeenCalled();
  });

  test('start a new file and a new folder for a Brain Editor', async () => {
    mountAs('editor');
    expect(await screen.findByText('Project tree')).toBeTruthy();

    chooseNewFileAndFolder();

    await vi.waitFor(() => expect(tree.startCreating).toHaveBeenCalledTimes(2));
    expect(tree.startCreating.mock.calls.map(([kind]) => kind)).toEqual(['file', 'folder']);
  });
});
