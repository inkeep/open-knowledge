import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { __resetContentTrashForTests, setContentTrashRetentionDays } from '@/lib/content-trash';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

type MenuItemProps = {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  [key: string]: unknown;
};

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({ children, disabled, onClick, variant: _variant, ...props }: MenuItemProps) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick} {...props}>
      {children}
    </button>
  );
}

function MenuContent({ children }: { children?: ReactNode }) {
  return <div role="menu">{children}</div>;
}

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-05-18T00:00:00.000Z' },
  {
    kind: 'document',
    docName: 'notes/source.mdx',
    docExt: '.mdx',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
];

class StubItem {
  expanded = false;
  selected = false;

  readonly path: string;
  private readonly directory: boolean;

  constructor(path: string, directory: boolean) {
    this.path = path;
    this.directory = directory;
  }

  getPath() {
    return this.path;
  }

  isDirectory() {
    return this.directory;
  }

  isExpanded() {
    return this.expanded;
  }

  expand() {
    this.expanded = true;
  }

  collapse() {
    this.expanded = false;
  }

  isSelected() {
    return this.selected;
  }

  select() {
    this.selected = true;
  }

  deselect() {
    this.selected = false;
  }

  focus() {}
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  startRenaming = vi.fn(() => {});

  getFocusedPath() {
    return this.focusedPath;
  }

  getFocusedIndex() {
    return -1;
  }

  getItemHeight() {
    return 24;
  }

  getSelectedPaths() {
    return this.selectedPaths;
  }

  getItem(path: string) {
    return this.items.get(path) ?? null;
  }

  resetPaths(paths: string[]) {
    this.items.clear();
    for (const path of paths) this.items.set(path, new StubItem(path, path.endsWith('/')));
  }

  subscribe() {
    return () => {};
  }

  onMutation() {
    return () => {};
  }

  isSearchOpen() {
    return false;
  }

  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }

  scrollToPath() {}
  move() {}
  remove() {}
}

let model = new StubModel();
const menuItem = { kind: 'file' as const, path: 'notes/source.mdx' };
let deleteConfirmationProps: {
  itemName?: string;
  customDetail?: ReactNode;
  customDescription?: ReactNode;
  customConfirmLabel?: string;
} | null = null;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function listingAndLocalBrain(): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, listingOf(DOCUMENTS).entries);
    if (/\/v1\/brains\/[^/]+$/.test(url))
      return Response.json({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof globalThis.fetch;
}

function installDesktopWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { platform: 'darwin', windowKind: 'main', config: {}, cloud: {} },
  });
  installClients(
    createDesktopClients({
      ...createLocalEndpointStandIn().inputs,
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      fetch: (url, init) => globalThis.fetch(url, init),
    }),
  );
}

function showLocalBrain(): void {
  installDesktopWindow();
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: 'http://127.0.0.1:5200',
    name: 'open-knowledge',
    folder: '/tmp/open-knowledge',
  });
}

function showCloudBrain(): void {
  installDesktopWindow();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001')),
    },
    name: 'Cloud brain',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'notes/source.mdx',
      activeTarget: { kind: 'doc', target: 'notes/source.mdx', docName: 'notes/source.mdx' },
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
      poolEntries: [],
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: vi.fn(() => {}) }) };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: vi.fn(() => {}) }) };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return { ...actual, OpenInAgentContextSubmenu: () => null };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return { ...actual, cancelHoverPrewarm: () => {}, scheduleHoverPrewarm: () => {} };
});
vi.doMock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return { ...actual, Dialog: PassThrough };
});
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: MenuItem,
    DropdownMenuContent: MenuContent,
    DropdownMenuItem: MenuItem,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: MenuContent,
    DropdownMenuSubTrigger: MenuItem,
    DropdownMenuTrigger: PassThrough,
  };
});
vi.doMock('@/components/ui/skeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/skeleton')>();
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <span className={className} />,
  };
});
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: (props: NonNullable<typeof deleteConfirmationProps>) => {
      deleteConfirmationProps = props;
      return <div data-testid="delete-confirmation-dialog" />;
    },
  };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return { ...actual, NewItemDialog: () => null };
});
vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return { ...actual, FILE_TREE_TAG_NAME: 'ok-file-tree', themeToTreeStyles: () => ({}) };
});
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu?: (item: typeof menuItem, context: { close: () => void }) => ReactNode;
    }) => (
      <div data-testid="fake-pierre-tree" role="tree">
        <button type="button" data-testid="tree-focus-target">
          Focus target
        </button>
        {renderContextMenu?.(menuItem, { close: () => {} })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { __resetDocIdentityCapabilityStoreForTests, setStoreOwnsDocIdentity } = await import(
  '@/lib/doc-identity-capability-store'
);
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { duplicateUnavailableMessage } = await import('@/lib/file-op-gating');

function renderFileTree() {
  return renderWithPersonalSettings(<FileTree />);
}

async function waitForWorkspace() {
  await waitFor(() =>
    expect(
      (screen.getByRole('menuitem', { name: 'Full path' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
}

function setStoreWithoutDuplicate(): void {
  setStoreOwnsDocIdentity(true);
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
}

function pressDeleteOnSource(): void {
  model.focusedPath = 'notes/source.mdx';
  model.selectedPaths = [];
  screen.getByTestId('tree-focus-target').focus();
  fireEvent.keyDown(document, { key: 'Delete' });
}

describe('FileTree delete wording and path copying by the brain a Desktop window shows', () => {
  beforeEach(() => {
    model = new StubModel();
    deleteConfirmationProps = null;
    vi.stubGlobal('fetch', listingAndLocalBrain());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
    __resetContentTrashForTests();
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('desktop delete confirmation drops Trash wording in a window showing a Cloud brain', async () => {
    showCloudBrain();
    act(() => setStoreWithoutDuplicate());
    renderFileTree();
    await screen.findByRole('menuitem', { name: duplicateUnavailableMessage() });

    pressDeleteOnSource();

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deleteConfirmationProps?.itemName).toBe('source.mdx');
    expect(deleteConfirmationProps?.customDetail).toBeUndefined();
    expect(deleteConfirmationProps?.customConfirmLabel).toBeUndefined();
  });

  test("desktop delete confirmation names the brain's Trash when a store-backed brain on this computer has local files", async () => {
    setContentTrashRetentionDays(30);
    showLocalBrain();
    act(() => setStoreWithoutDuplicate());
    renderFileTree();
    await screen.findByRole('menuitem', { name: duplicateUnavailableMessage() });
    await waitForWorkspace();

    pressDeleteOnSource();

    await screen.findByTestId('delete-confirmation-dialog');
    expect(renderedMessageText(deleteConfirmationProps?.customDescription)).toBe(
      'Are you sure you want to move source.mdx to the Trash? You can restore it from the Trash in brain settings for 30 days.',
    );
    expect(deleteConfirmationProps?.customDetail).toBeUndefined();
    expect(deleteConfirmationProps?.customConfirmLabel).toBe('Move to Trash');
  });

  test("desktop delete confirmation names the brain's Trash on a disk-backed brain on this computer", async () => {
    setContentTrashRetentionDays(30);
    showLocalBrain();
    renderFileTree();
    await screen.findByRole('menuitem', { name: /duplicate/i });
    await waitForWorkspace();

    pressDeleteOnSource();

    await screen.findByTestId('delete-confirmation-dialog');
    expect(renderedMessageText(deleteConfirmationProps?.customDescription)).toBe(
      'Are you sure you want to move source.mdx to the Trash? You can restore it from the Trash in brain settings for 30 days.',
    );
    expect(deleteConfirmationProps?.customDetail).toBeUndefined();
    expect(deleteConfirmationProps?.customConfirmLabel).toBe('Move to Trash');
  });

  test('row menu Copy path offers Full path, enabled once the workspace loads, in a window showing a brain on this computer', async () => {
    showLocalBrain();
    renderFileTree();

    expect(await screen.findByRole('menuitem', { name: 'Relative path' })).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByRole('menuitem', { name: 'Full path' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  test('row menu Copy path hides Full path and keeps Relative path in a window showing a Cloud brain', async () => {
    showCloudBrain();
    renderFileTree();

    expect(await screen.findByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^copy path$/i })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
