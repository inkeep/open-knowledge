import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { I18nProvider } from '@lingui/react';
import { cleanup, screen } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import { FILE_SIDEBAR_SIDE_KEY, swapEditorSidebars } from '@/lib/sidebar-side-store';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';

const CONTENT_DIR = '/Users/sam/Shopping list';
const DOC_TARGET = {
  kind: 'doc',
  target: 'untitled',
  documentPath: 'untitled',
} satisfies ResolvedNavigationTarget;

const rig = vi.hoisted(() => ({
  cover: true,
  dismissed: 0,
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
        getFolderState: () => ({ folderCount: 1, expandedCount: 0 }),
        isCreationTargetCleared: () => false,
        startCreating: () => {},
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <div data-testid="mock-file-tree">Files</div>;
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
vi.mock('@/components/ui/base-sidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-sidebar')>();
  return {
    ...actual,
    Sidebar: PassThrough,
    SidebarContent: PassThrough,
    SidebarFooter: PassThrough,
    SidebarGroup: PassThrough,
  };
});
vi.mock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileSidebarProvider')>();
  return {
    ...actual,
    FileSidebarFrame: PassThrough,
    FileSidebarRail: () => null,
    useFileSidebar: () => ({
      state: 'expanded',
      toggleSidebar: () => {},
      setOpen: () => {},
      cover: rig.cover,
      dismissCover: () => {
        rig.dismissed += 1;
      },
    }),
  };
});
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
  useDocumentContext: () => ({ activePath: 'untitled', activeTarget: DOC_TARGET }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: CONTENT_DIR, pathSeparator: '/' }),
}));

const { FileSidebar } = await import('./FileSidebar');

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  rig.cover = true;
  rig.dismissed = 0;
  await page.viewport(390, 844);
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function mountSidebar() {
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <div className="w-[390px]">
          <FileSidebar />
        </div>
      </TooltipProvider>
    </I18nProvider>,
  );
  await screen.findByText('Shopping list');
}

describe('Mobile Files cover header layout', () => {
  test('places the close button at the trailing edge so the brain caret stays aligned on the leading edge', async () => {
    rig.cover = true;
    await mountSidebar();

    const trigger = screen.getByRole('button', { name: 'Shopping list' });
    const toolbar = screen.getByTestId('sidebar-toolbar');
    const closeButton = screen.getByRole('button', { name: 'Back to editor' });
    const skillsTrigger = screen.getByRole('button', { name: 'Skills Studio' });

    const triggerRect = trigger.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    const closeRect = closeButton.getBoundingClientRect();
    const skillsRect = skillsTrigger.getBoundingClientRect();

    expect(Math.abs(triggerRect.left - skillsRect.left)).toBeLessThanOrEqual(1);
    expect(closeRect.left).toBeGreaterThanOrEqual(toolbarRect.right - 1);
    expect(closeButton.querySelector('svg.lucide-panel-left-close')).not.toBeNull();
    const separator = document.querySelector<HTMLElement>('[data-slot="separator"]');
    if (!separator) throw new Error('expected separator before cover close button');
    const separatorRect = separator.getBoundingClientRect();
    expect(separatorRect.left).toBeGreaterThanOrEqual(toolbarRect.right - 1);
    expect(closeRect.left).toBeGreaterThanOrEqual(separatorRect.right - 1);

    await userEvent.click(closeButton);
    expect(rig.dismissed).toBe(1);

    closeButton.focus();
    await userEvent.keyboard('{Escape}');
    expect(rig.dismissed).toBe(2);
  });

  test('switches the cover close icon to PanelRightClose when the file sidebar is docked on the right', async () => {
    rig.cover = true;
    swapEditorSidebars();
    try {
      await mountSidebar();
      const closeButton = screen.getByRole('button', { name: 'Back to editor' });
      expect(closeButton.querySelector('svg.lucide-panel-right-close')).not.toBeNull();
    } finally {
      swapEditorSidebars();
      localStorage.removeItem(FILE_SIDEBAR_SIDE_KEY);
    }
  });

  test('toggling the brain header caret hides and reveals the file tree', async () => {
    rig.cover = true;
    await mountSidebar();

    const trigger = screen.getByRole('button', { name: 'Shopping list' });
    expect(screen.getByTestId('mock-file-tree')).toBeVisible();

    await userEvent.click(trigger);
    expect(screen.queryByTestId('mock-file-tree')).toBeNull();

    await userEvent.click(trigger);
    expect(screen.getByTestId('mock-file-tree')).toBeVisible();
  });

  test('docked desktop mode omits the cover close button and keeps the brain caret at the same leading edge', async () => {
    rig.cover = false;
    await mountSidebar();

    expect(screen.queryByRole('button', { name: 'Back to editor' })).toBeNull();
    const triggerRect = screen
      .getByRole('button', { name: 'Shopping list' })
      .getBoundingClientRect();
    const skillsRect = screen
      .getByRole('button', { name: 'Skills Studio' })
      .getBoundingClientRect();
    expect(Math.abs(triggerRect.left - skillsRect.left)).toBeLessThanOrEqual(1);
  });
});
