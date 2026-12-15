import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  CreatePageRequestSchema,
  type DocumentListEntry,
} from '@inkeep/openknowledge-core/schemas/api';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getCloudFolderState } from '@/lib/cloud-folder-state';
import type { OkEditorViewMenuStateChange } from '@/lib/desktop-bridge-types';
import {
  DESKTOP_CLOUD_BRAIN_URL,
  type DesktopCloudHostOptions,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { applyToggleAtEveryWidth, SIDEBAR_PINS_KEY } from '@/lib/sidebar-pin-store';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { FileSidebar } from './FileSidebar';
import { FileSidebarProvider } from './FileSidebarProvider';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import { type ResolvedNavigationTarget, resolveNavigationTarget } from './navigation-targets';
import { PageListProvider } from './PageListContext';
import { TooltipProvider } from './ui/tooltip';

const scenario = vi.hoisted((): { activeTarget: ResolvedNavigationTarget | null } => ({
  activeTarget: null,
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeDocName: null,
    activeTarget: scenario.activeTarget,
    closeDocument: () => {},
    closeTabs: () => {},
    isNewTabActive: false,
    openTarget: () => {},
    poolEntries: [],
    prewarm: () => {},
  }),
}));

const MODIFIED = '2026-10-01T00:00:00.000Z';
const FolderCreateBody =
  publicApiContract.brains.folders.create['~orpc'].inputSchemas[0].shape.body;

function folder(path: string): DocumentListEntry {
  return {
    kind: 'folder',
    path,
    docExt: '.md',
    modified: MODIFIED,
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
  };
}

function documentEntry(docName: string): DocumentListEntry {
  return {
    kind: 'document',
    docName,
    docExt: '.md',
    modified: MODIFIED,
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
  };
}

function installWindow(
  options: DesktopCloudHostOptions,
  entries: readonly DocumentListEntry[] = [],
) {
  const host = installDesktopCloudHost(options);
  const originalLocation = location.href;
  onTestFinished(() => {
    host.uninstall();
    setBrowserBrainId(null);
    scenario.activeTarget = null;
    history.replaceState(null, '', originalLocation);
  });

  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const { endpoint } = host;
  const listed = [...entries];
  const created: string[] = [];
  const showItemInFolder = vi.fn(async (_path: string) => {});
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...window.okDesktop,
      shell: { ...window.okDesktop?.shell, showItemInFolder },
      platform: options.platform ?? 'darwin',
    },
  });
  endpoint.answerCloud('brains.space.get', () => ({
    state: 'ok',
    usedBytes: 0,
    sampledAt: MODIFIED,
    stopBytes: null,
    warnAtBytes: null,
    resumeBelowBytes: null,
  }));
  const answerListing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const listing =
      parseNamespaceRequest(request.url, { body }) ??
      expect.unreachable('Expected a namespace listing request');
    return namespaceListingResponse(listing, listed, {
      revision: 1 + created.length,
    });
  };
  endpoint.answerCloud('brains.files.list', answerListing);
  endpoint.answerCloud('brains.folders.revisions.get', answerListing);
  endpoint.answerCloud('brains.documents.create', async (request) => {
    const { path } = CreatePageRequestSchema.parse(await request.json());
    const docName = path.replace(/\.md$/, '');
    created.push(path);
    listed.push(documentEntry(docName));
    return { docName };
  });
  endpoint.answerCloud('brains.folders.create', async (request) => {
    const { path } = FolderCreateBody.parse(await request.json());
    created.push(path);
    listed.push(folder(path));
    return {
      folder: {
        kind: 'folder',
        id: generateResourceId('folder'),
        brainId: generateResourceId('brain'),
        path,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
        hasChildren: false,
      },
    };
  });
  return { host, created, listed, showItemInFolder };
}

function mountSidebar() {
  applyToggleAtEveryWidth('left', 'open');
  onTestFinished(() => localStorage.removeItem(SIDEBAR_PINS_KEY));
  return renderWithPersonalSettings(
    <TooltipProvider delayDuration={0}>
      <ExternalHandoffGateProvider>
        <FileSidebarProvider>
          <PageListProvider>
            <FileSidebar />
          </PageListProvider>
        </FileSidebarProvider>
      </ExternalHandoffGateProvider>
    </TooltipProvider>,
  );
}

const toolbar = () => page.getByRole('group', { name: 'Files toolbar' });
const menu = () => page.getByRole('menu');
const action = (name: string) => menu().getByRole('menuitem', { name, exact: true });

async function openEmptySpaceMenu() {
  await page.getByText('No files yet.', { exact: true }).click({ button: 'right' });
  await expect.element(menu()).toBeVisible();
}

async function openTreeOptions() {
  await toolbar().getByRole('button', { name: 'Tree view options' }).click();
  await expect.element(menu()).toBeVisible();
}

test('the expanded desktop file list starts with its brain row and its toolbar', async () => {
  installWindow({ bound: false });
  mountSidebar();

  const row = page.getByRole('button', { name: 'Cloud brain', exact: true });
  await expect.element(row).toBeVisible();
  const sidebar = page.getByRole('navigation', { name: 'File sidebar' });
  await expect.element(sidebar.getByRole('group', { name: 'Files toolbar' })).toBeVisible();
  const brainRow = row.element().parentElement ?? expect.unreachable('The brain row is missing');
  expect(brainRow).toContainElement(toolbar().element());
  expect(brainRow.getBoundingClientRect().top).toBe(sidebar.element().getBoundingClientRect().top);
  expect(sidebar.getByRole('button').elements()[0]).toBe(row.element());
  expect(
    sidebar.getByRole('button', { name: /^(Back|Forward|Search|Project switcher)$/ }).query(),
  ).toBeNull();
});

test('the New file tooltip shows its shortcut', async () => {
  installWindow({ bound: false });
  mountSidebar();

  const shortcut = page.getByRole('tooltip', {
    name: `New file ${formatShortcutLabel('new-item')}`,
  });
  await toolbar().getByRole('button', { name: 'New file' }).hover();
  await expect.element(shortcut).toBeInTheDocument();
  expect(shortcut.element().querySelector('kbd')).toHaveTextContent(formatShortcut('new-item'));
});

test('the Tree view options tooltip has no shortcut', async () => {
  installWindow({ bound: false }, [folder('docs'), documentEntry('docs/guide')]);
  mountSidebar();
  await expect.element(page.getByRole('treeitem', { name: 'docs', exact: true })).toBeVisible();

  await toolbar().getByRole('button', { name: 'Tree view options' }).hover();
  const tooltip = page.getByRole('tooltip', { name: 'Tree view options', exact: true });
  await expect.element(tooltip).toHaveTextContent('Tree view options');
  expect(tooltip.element().querySelector('kbd')).toBeNull();
});

test('the Tree view options menu closes when its last action disappears', async () => {
  const { listed } = installWindow({ bound: false }, [folder('docs'), documentEntry('docs/guide')]);
  mountSidebar();
  await expect.element(page.getByRole('treeitem', { name: 'docs', exact: true })).toBeVisible();
  await openTreeOptions();
  await expect.element(action('Expand all')).toBeVisible();

  listed.splice(0);
  emitDocumentsChanged(['files'], { dirs: [''] });

  await expect.element(action('Expand all')).not.toBeInTheDocument();
  await expect.element(menu()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole('treeitem', { name: 'docs', exact: true }))
    .not.toBeInTheDocument();
  await expect.element(toolbar().getByRole('button', { name: 'Tree view options' })).toBeDisabled();
  await expect
    .element(page.getByRole('button', { name: 'Cloud brain', exact: true }))
    .toHaveFocus();
});

test.each([
  { name: 'New file', folderPath: 'docs', expectedPath: 'docs/Untitled.md' },
  { name: 'New folder', folderPath: 'docs', expectedPath: 'docs/New Folder' },
  { name: 'New file', folderPath: '.openknowledge/skills/writer', expectedPath: 'Untitled.md' },
  { name: 'New folder', folderPath: '.openknowledge/skills/writer', expectedPath: 'New Folder' },
  { name: 'New file', folderPath: 'docs/.obsidian', expectedPath: 'docs/.obsidian/Untitled.md' },
])(
  'toolbar $name with $folderPath open starts $expectedPath',
  async ({ name, folderPath, expectedPath }) => {
    const pages = ['docs/intro', 'docs/.obsidian/snippets', '.openknowledge/skills/writer/SKILL'];
    const { created } = installWindow({ bound: false }, pages.map(documentEntry));
    scenario.activeTarget = resolveNavigationTarget(`${folderPath}/`, {
      pages: new Set(pages),
    });
    expect(scenario.activeTarget.kind).toBe('folder');
    mountSidebar();
    await expect.element(page.getByRole('treeitem', { name: 'docs', exact: true })).toBeVisible();

    await toolbar().getByRole('button', { name, exact: true }).click();

    await expect.element(page.getByRole('textbox')).toBeVisible();
    expect(created).toEqual([]);
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => created).toEqual([expectedPath]);
  },
);

test('Expand all and Collapse all update the folders and disappear when there is nothing left to do', async () => {
  installWindow({ bound: false }, [
    folder('docs'),
    folder('notes'),
    documentEntry('docs/guide'),
    documentEntry('notes/draft'),
  ]);
  mountSidebar();
  const docs = page.getByRole('treeitem', { name: 'docs', exact: true });
  const notes = page.getByRole('treeitem', { name: 'notes', exact: true });
  await docs.click();
  await expect.element(docs).toHaveAttribute('aria-expanded', 'true');
  await expect.element(notes).toHaveAttribute('aria-expanded', 'false');

  await openTreeOptions();
  await expect.element(action('Collapse all')).toBeVisible();
  await action('Expand all').click();
  await expect.element(notes).toHaveAttribute('aria-expanded', 'true');

  await openTreeOptions();
  expect(action('Expand all').query()).toBeNull();
  await action('Collapse all').click();
  await expect.element(docs).toHaveAttribute('aria-expanded', 'false');
  await expect.element(notes).toHaveAttribute('aria-expanded', 'false');

  await openTreeOptions();
  await expect.element(action('Expand all')).toBeVisible();
  expect(action('Collapse all').query()).toBeNull();
});

test('Escape closes the empty-space menu before Tree view options opens, so only one menu stays open', async () => {
  installWindow({ bound: false }, [folder('docs'), documentEntry('docs/guide')]);
  mountSidebar();
  await expect.element(page.getByRole('treeitem', { name: 'docs', exact: true })).toBeVisible();
  const content = document.querySelector<HTMLElement>('[data-slot="sidebar-content"]');
  if (content === null) throw new Error('the sidebar rendered no content area');
  await userEvent.click(content, { button: 'right', position: { x: 8, y: 8 } });
  const contextMenu = page.getByTestId('empty-space-menu-expand-all');
  await expect.element(contextMenu).toBeVisible();
  const contextPopup = contextMenu.element().closest('[role="menu"]');
  if (contextPopup === null) throw new Error('the empty-space menu rendered no popup');

  await userEvent.keyboard('{Escape}');
  await userEvent.click(toolbar().getByRole('button', { name: 'Tree view options' }));

  const expandAll = page.getByRole('menuitem', { name: 'Expand all', exact: true });
  await expect
    .poll(() => ({
      contextPopupConnected: contextPopup.isConnected,
      menuOpenStates: menu()
        .elements()
        .map((popup) => popup.hasAttribute('data-open')),
      expandAllCount: expandAll.elements().length,
    }))
    .toEqual({ contextPopupConnected: false, menuOpenStates: [true], expandAllCount: 1 });
});

test('the View menu report follows the folders a person opens and Expand all', async () => {
  installWindow({ bound: false }, [
    folder('docs'),
    folder('notes'),
    documentEntry('docs/guide'),
    documentEntry('notes/draft'),
  ]);
  const reported = vi.fn((_change: OkEditorViewMenuStateChange) => {});
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { ...window.okDesktop, editor: { notifyViewMenuStateChanged: reported } },
  });
  const lastTreeReport = () =>
    reported.mock.calls.findLast(([change]) => 'canExpandAll' in change)?.[0];
  mountSidebar();
  const docs = page.getByRole('treeitem', { name: 'docs', exact: true });
  const notes = page.getByRole('treeitem', { name: 'notes', exact: true });
  await expect.element(notes).toHaveAttribute('aria-expanded', 'false');
  await expect
    .poll(lastTreeReport)
    .toEqual({ canExpandAll: true, canCollapseAll: false, sidebarVisible: true });

  await docs.click();
  await expect.element(docs).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(lastTreeReport)
    .toEqual({ canExpandAll: true, canCollapseAll: true, sidebarVisible: true });

  await openTreeOptions();
  await action('Expand all').click();
  await expect.element(notes).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(lastTreeReport)
    .toEqual({ canExpandAll: false, canCollapseAll: true, sidebarVisible: true });
});

test.each([
  { name: 'New file', path: 'Untitled.md' },
  { name: 'New folder', path: 'New Folder' },
])(
  'the empty-space menu starts $name at the Cloud brain root without a local workspace',
  async ({ name, path }) => {
    const { created } = installWindow({ bound: false, agent: 'running' });
    onTestFinished(__resetFileOpsCapabilityStoreForTests);
    setFileOpsCapabilities(
      { ...DISK_FILE_OPS_CAPABILITIES, duplicate: false, upload: false },
      true,
    );
    mountSidebar();

    await expect.element(toolbar().getByRole('button', { name, exact: true })).toBeEnabled();
    await openEmptySpaceMenu();
    await expect.element(action(name)).toBeEnabled();
    await action(name).click();

    await expect.element(page.getByRole('textbox')).toBeVisible();
    expect(created).toEqual([]);
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => created).toEqual([path]);
  },
);

test.each([
  { platform: 'darwin', label: 'Reveal in Finder' },
  { platform: 'win32', label: 'Reveal in File Explorer' },
  { platform: 'linux', label: 'Open containing folder' },
] as const)(
  'an active $platform sync reveals the Cloud brain root with "$label"',
  async ({ platform, label }) => {
    const { host, showItemInFolder } = installWindow({ bound: true, agent: 'running', platform });
    mountSidebar();

    await openEmptySpaceMenu();
    await expect.element(action(label)).toBeEnabled();
    await expect.element(action(label)).toHaveTextContent(label);
    await action(label).click();

    expect(host.syncedReveals).toEqual([{ kind: 'root' }]);
    expect(showItemInFolder).not.toHaveBeenCalled();
  },
);

test.each([
  { label: 'folder sync is off', bound: false, agent: 'running' },
  { label: 'the sync agent is stopped', bound: true, agent: 'stopped' },
  { label: 'the sync agent is starting', bound: true, agent: 'connecting' },
] as const)('Reveal stays disabled with "No workspace" while $label', async ({ bound, agent }) => {
  const { host } = installWindow({ bound, agent });
  const settleStatus = host.holdAgentStatusReads();
  onTestFinished(settleStatus);
  mountSidebar();
  await openEmptySpaceMenu();
  await settleStatus();
  await expect
    .poll(() => getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL))
    .toEqual(bound ? expect.objectContaining({ projectUrl: DESKTOP_CLOUD_BRAIN_URL }) : null);

  const unavailable = action('Reveal in Finder, No workspace');
  await expect.element(unavailable).toBeDisabled();
  await expect.element(unavailable.getByText('No workspace', { exact: true })).toBeVisible();

  host.setBound(true);
  host.setAgent('running');
  await expect.element(action('Reveal in Finder')).toBeEnabled();
});

test('Reveal follows folder sync turning off and the agent stopping while its menu is open', async () => {
  const { host } = installWindow({ bound: true, agent: 'running' });
  mountSidebar();
  await openEmptySpaceMenu();
  const enabled = action('Reveal in Finder');
  const unavailable = action('Reveal in Finder, No workspace');
  await expect.element(enabled).toBeEnabled();
  const originalItem = enabled.element();

  host.setBound(false);
  await expect.element(unavailable).toBeDisabled();
  host.setBound(true);
  await expect.element(enabled).toBeEnabled();
  host.setAgent('stopped');
  await expect.element(unavailable).toBeDisabled();

  expect(unavailable.element()).toBe(originalItem);
});

test('Reveal is disabled with "No workspace" in a Cloud window without the sync host', async () => {
  installWindow({ bound: true });
  mountSidebar();
  await openEmptySpaceMenu();

  await expect.element(action('New file')).toBeEnabled();
  await expect.element(action('Reveal in Finder, No workspace')).toBeDisabled();
});
