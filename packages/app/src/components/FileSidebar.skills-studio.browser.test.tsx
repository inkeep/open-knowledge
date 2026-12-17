import { CloudBrainIdSchema } from '@inkeep/openknowledge-core/names';
import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { I18nProvider } from '@lingui/react';
import { cleanup, screen, within } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { i18n } from '@/lib/i18n';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';

const CONTENT_DIR = '/Users/sam/acme-handbook';
const DOC_TARGET = {
  kind: 'doc',
  target: 'guides/onboarding',
  documentPath: 'guides/onboarding',
} satisfies ResolvedNavigationTarget;

const rig = vi.hoisted(() => ({
  activeTarget: null as ResolvedNavigationTarget | null,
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

beforeEach(() => {
  rig.activeTarget = DOC_TARGET;
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/files'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
            folderRevision: null,
          } satisfies FilePage),
        )
      : beneath(input, init),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      config: { projectPath: CONTENT_DIR, capabilities: { localFs: true, localGit: true } },
      project: { listRecent: async () => [] },
      editor: { notifyViewMenuStateChanged: () => {} },
      onMenuAction: () => () => {},
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
});

async function mountSidebar(sidebar = <FileSidebar />) {
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>{sidebar}</TooltipProvider>
    </I18nProvider>,
  );
  await screen.findByText('Files');
}

async function openTreeOptions() {
  await userEvent.click(screen.getByRole('button', { name: 'Tree view options' }));
  return screen.findByTestId('tree-options-menu');
}

describe('Skills Studio in the file sidebar', () => {
  test('the desktop app shows the dock', async () => {
    await mountSidebar();
    expect(screen.getByTestId('skills-dock')).toBeTruthy();
  });

  test('the Cloud web app shows the dock and keeps the hidden-files switch', async () => {
    Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
    const marker = markPageAsCloudWeb();
    onTestFinished(() => marker.remove());
    expect(brainCapabilities().textDocuments).toBe('catalog');
    const server = pageCloudServer();
    installClients(createWebClients({ cloudServer: server, onSignedIn: () => {} }));
    await mountSidebar(
      <DeviceBrainSettingsHost
        brain={{
          host: 'cloud',
          account: { server, accountId: 'usr_ada' },
          workspaceId: 'workspace',
          brainId: CloudBrainIdSchema.parse('11111111-2222-4333-8444-555555555555'),
        }}
      >
        <FileSidebar />
      </DeviceBrainSettingsHost>,
    );

    expect(screen.getByTestId('skills-dock')).toBeTruthy();
    const menu = await openTreeOptions();
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Hidden files' })).toBeTruthy();
  });
});
