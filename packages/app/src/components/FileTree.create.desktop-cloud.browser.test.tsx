import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import type { Notice } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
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

const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const OFFLINE_CREATE_MESSAGE =
  "You're offline or can't reach the cloud. Reconnect to create files or folders.";

const toastErrorMock = vi.fn<(notice: Notice) => void>();
const addPageMock = vi.fn(() => {});

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-05-18T00:00:00.000Z' },
  {
    kind: 'document',
    docName: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
];

const CREATE_REQUEST = /\/v1\/brains\/[^/]+\/(documents|folders)$/;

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
  items = new Map<string, StubItem>();
  startRenaming = vi.fn<(path: string) => void>();

  getFocusedPath() {
    return null;
  }

  getFocusedIndex() {
    return -1;
  }

  getItemHeight() {
    return 24;
  }

  getSelectedPaths() {
    return [];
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

  move() {}
  remove(path: string) {
    this.items.delete(path);
  }
}

const model = new StubModel();
let renameTree: (event: {
  sourcePath: string;
  destinationPath: string;
  isFolder: boolean;
}) => void = () => {};
const menuItem = { kind: 'directory' as const, path: 'notes/' };

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const sentCreates: string[] = [];

function offlineCreates(): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, listingOf(DOCUMENTS).entries);
    if (init?.method === 'POST' && CREATE_REQUEST.test(new URL(url).pathname)) {
      sentCreates.push(new URL(url).pathname);
      throw new TypeError('offline');
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof globalThis.fetch;
}

function showCloudBrain(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'main', config: {}, cloud: {} },
  });
  installClients(
    createDesktopClients({
      ...createLocalEndpointStandIn().inputs,
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      fetch: (url, init) => globalThis.fetch(url, init),
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(CLOUD_BRAIN_ID)),
    },
    name: 'Cloud brain',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') toastErrorMock(notice);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'notes/source.md',
      activeTarget: { kind: 'doc', target: 'notes/source.md', docName: 'notes/source.md' },
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
      setSkillsSidebar: () => {},
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: addPageMock }) };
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
  return { ...actual, DeleteConfirmationDialog: () => null };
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
    useFileTree: (options: { renaming: { onRename: typeof renameTree } }) => {
      renameTree = options.renaming.onRename;
      return { model };
    },
    FileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu?: (item: typeof menuItem, context: { close: () => void }) => ReactNode;
    }) => (
      <div data-testid="fake-pierre-tree" role="tree">
        {renderContextMenu?.(menuItem, { close: () => {} })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const SENDS_OF_A_LOST_CHANGE = 4;

describe('FileTree creation in a Desktop window showing a Cloud brain', () => {
  beforeEach(() => {
    model.items.clear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    vi.stubGlobal('fetch', offlineCreates());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    showCloudBrain();
  });

  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('desktop cloud reports offline file and folder creation honestly', async () => {
    const user = userEvent.setup();
    sentCreates.length = 0;
    renderWithPersonalSettings(<FileTree />);

    for (const kind of ['file', 'folder'] as const) {
      toastErrorMock.mockClear();
      model.startRenaming.mockClear();
      await user.click(
        await screen.findByRole('menuitem', {
          name: kind === 'file' ? /new file/i : /new folder/i,
        }),
      );
      await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
      expect(sentCreates).toHaveLength(kind === 'file' ? 0 : SENDS_OF_A_LOST_CHANGE);
      const placeholder = String(model.startRenaming.mock.calls.at(-1)?.[0]);
      await act(async () => {
        renameTree({
          sourcePath: placeholder.replace(/\/$/, ''),
          destinationPath: kind === 'file' ? 'notes/Ideas.md' : 'notes/Plans',
          isFolder: kind === 'folder',
        });
      });
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(
          expect.objectContaining({
            title: OFFLINE_CREATE_MESSAGE,
            lifetime: { kind: 'until-closed' },
          }),
        ),
      );
    }
    expect(sentCreates).toHaveLength(2 * SENDS_OF_A_LOST_CHANGE);
    expect(addPageMock).not.toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('usePageList');
