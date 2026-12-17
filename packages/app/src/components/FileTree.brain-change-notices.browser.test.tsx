import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { FileTreeDropResult } from '@pierre/trees';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  fileDeletedAnswer,
  fileMovedAnswer,
  fixtureId,
  fixtureLookupAnswer,
  fixtureTrashEntry,
  namespaceListingResponse,
  parseFileActionRequest,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({
  children,
  disabled,
  onClick,
  variant: _variant,
  ...props
}: {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  [key: string]: unknown;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => onClick?.()}
      {...props}
    >
      {children}
    </button>
  );
}

function MenuContent({ children }: { children?: ReactNode }) {
  return <div role="menu">{children}</div>;
}

const ATLAS = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const BINDER = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const ATLAS_SERVER = 'http://127.0.0.1:4242';
const BINDER_SERVER = 'http://127.0.0.1:4343';
const SOURCE_DELETE = `/v1/brains/${ATLAS}/documents/${fixtureId('document', 'notes/source.md')}`;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const FIRST_LISTING_TIMEOUT_MS = 10_000;

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-11-04T00:00:00.000Z' },
  {
    kind: 'document',
    documentPath: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes/other.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
  { kind: 'folder', path: 'archive', size: 0, modified: '2026-11-04T00:00:00.000Z' },
];

const SKILL_FOLDERS = new Set(['alpha', 'beta', 'gamma'].map((name) => `.claude/skills/${name}`));

function listedAt(kind: 'document' | 'folder', path: string): boolean {
  if (kind === 'folder' && SKILL_FOLDERS.has(path)) return true;
  return DOCUMENTS.some((entry) =>
    kind === 'folder'
      ? entry.kind === 'folder' && entry.path === path
      : entry.kind === 'document' && entry.documentPath === path,
  );
}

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

function showTreeRenameInput(path: string) {
  const shadow = document.querySelector('ok-file-tree')?.shadowRoot;
  if (!shadow) return;
  shadow.querySelector('[data-item-rename-input]')?.closest('[data-item-path]')?.remove();
  const row = document.createElement('div');
  row.dataset.itemPath = path;
  const input = document.createElement('input');
  input.setAttribute('data-item-rename-input', '');
  row.append(input);
  shadow.append(row);
}

function mountTreeElement(host: HTMLDivElement | null) {
  if (host === null || host.querySelector('ok-file-tree') !== null) return;
  const tree = document.createElement('ok-file-tree');
  tree.attachShadow({ mode: 'open' });
  host.append(tree);
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  startRenaming = vi.fn((path: string) => showTreeRenameInput(path));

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
  remove(path: string) {
    this.items.delete(path);
  }
}

type FileAction = 'move' | 'delete' | 'duplicate';

interface SentWrite {
  readonly origin: string;
  readonly path: string;
  readonly action: FileAction | null;
  readonly body: unknown;
}

const model = new StubModel();
const menuItem = { kind: 'file' as const, path: 'notes/source.md' };
const tree: { drop: ((event: FileTreeDropResult) => void) | null } = { drop: null };
let deleteConfirmation: {
  customConfirmLabel?: string;
  onDelete?: (input?: unknown) => void | Promise<void>;
} | null = null;
let writes: SentWrite[] = [];
let held: { readonly action: FileAction; readonly count: number } | null = null;

function sentWrites(path: string): SentWrite[] {
  return writes.filter((write) => write.path === path);
}

function sentActions(action: FileAction): SentWrite[] {
  return writes.filter((write) => write.action === action);
}

function heldUntilAborted(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function showLocalBrain(brainId: string, server: string, name: string): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(brainId)) },
    server,
    name,
    folder: `/Users/someone/${name}`,
  });
}

function installLocalWindow(
  answer?: (target: URL, init: RequestInit) => Response | Promise<Response>,
): void {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      ...endpoint.inputs,
      fetch: async (url, init) => {
        const target = new URL(url);
        if (target.origin !== ATLAS_SERVER && target.origin !== BINDER_SERVER)
          return endpoint.inputs.fetch(url, init);
        const body = typeof init.body === 'string' ? init.body : undefined;
        const listing = parseNamespaceRequest(url, { body });
        if (listing) return namespaceListingResponse(listing, listingOf(DOCUMENTS).entries);
        const lookup = fixtureLookupAnswer(url, init, listedAt);
        if (lookup) return lookup;
        const brainRead = /^\/v1\/brains\/([^/]+)$/.exec(target.pathname);
        if (brainRead && (init.method ?? 'GET') === 'GET')
          return Response.json({
            kind: 'local',
            id: brainRead[1],
            name: target.origin === ATLAS_SERVER ? 'Atlas' : 'Binder',
            folder: `/Users/someone/${target.origin === ATLAS_SERVER ? 'Atlas' : 'Binder'}`,
          });
        const fileAction = parseFileActionRequest(url, init);
        writes.push({
          origin: target.origin,
          path: target.pathname,
          action: fileAction?.action ?? null,
          body: body === undefined ? null : JSON.parse(body),
        });
        if (answer !== undefined) return answer(target, init);
        if (held !== null && fileAction?.action === held.action) {
          if (sentActions(held.action).length >= held.count) return heldUntilAborted(init.signal);
        }
        if (fileAction?.action === 'delete')
          return fileDeletedAnswer(
            fileAction,
            fixtureTrashEntry('document', fileAction.path ?? '', `trash-${writes.length}`),
          );
        if (fileAction?.action === 'move')
          return fileMovedAnswer(fileAction, String(fileAction.body.path));
        return Response.json({});
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', windowKind: 'main', config: {} },
  });
  showLocalBrain(ATLAS, ATLAS_SERVER, 'Atlas');
}

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: 'notes/source.md',
      activeTarget: { kind: 'doc', target: 'notes/source.md', documentPath: 'notes/source.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTabs: [],
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
      setSkillsSidebar: () => {},
      poolEntries: [],
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    usePageList: () => pageListDouble(),
  };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
  };
});
vi.doMock('@/hooks/use-folder-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFolderConfig: () => ({
      state: { status: 'ready', data: { folder: { templates_available: [] } } },
      refresh: () => {},
    }),
  };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
  };
});
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<object>();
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
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    DeleteConfirmationDialog: (props: NonNullable<typeof deleteConfirmation>) => {
      deleteConfirmation = props;
      return null;
    },
  };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFileTree: (options: {
      dragAndDrop?: { onDropComplete?: (event: FileTreeDropResult) => void };
    }) => {
      tree.drop = options.dragAndDrop?.onDropComplete ?? null;
      return { model };
    },
    FileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu?: (item: typeof menuItem, context: { close: () => void }) => ReactNode;
    }) => (
      <div role="tree">
        <div ref={mountTreeElement} />
        {renderContextMenu?.(menuItem, { close: () => {} })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { SkillBulkDeleteDialog } = await import('./SkillBulkDeleteDialog');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetContentTrashForTests, setDeleteUndo } = await import('@/lib/content-trash');

async function renderTree() {
  const view = renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <ConflictsProvider>
        <FileTree />
        <BaseToaster />
      </ConflictsProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull(), {
    timeout: FIRST_LISTING_TIMEOUT_MS,
  });
  await act(async () => {});
  return view;
}

async function deleteBothSelectedPages() {
  model.selectedPaths = ['notes/source.md', 'notes/other.md'];
  await renderTree();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete 2 items' }));
  await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
  void deleteConfirmation?.onDelete?.();
}

function dropBothPagesIntoArchive() {
  const drop = tree.drop ?? expect.unreachable('the tree takes drops');
  act(() => {
    void drop({
      operation: 'move',
      draggedPaths: ['notes/source.md', 'notes/other.md'],
      target: {
        kind: 'directory',
        directoryPath: 'archive/',
        flattenedSegmentPath: null,
        hoveredPath: 'archive/',
      },
    });
  });
}

beforeEach(() => {
  deleteConfirmation = null;
  writes = [];
  held = null;
  tree.drop = null;
  model.selectedPaths = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  installLocalWindow();
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
});

describe('a change to several items in the tree that a brain change cuts short', () => {
  for (const platform of ['darwin', 'win32']) {
    test(`on ${platform} a delete cut during its first request names the brain's Trash and sends nothing further`, async () => {
      held = { action: 'delete', count: 1 };
      Object.defineProperty(window, 'okDesktop', {
        configurable: true,
        writable: true,
        value: { ...window.okDesktop, platform },
      });
      model.selectedPaths = ['notes/source.md', 'notes/other.md'];
      const view = await renderTree();
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete 2 items' }));
      const confirm = await waitFor(() => issued(deleteConfirmation?.onDelete));
      const oldScope = getBrainScopeSignal();
      const deletion = confirm();
      await waitFor(() => expect(sentActions('delete')).toHaveLength(1));

      view.rerender(<BaseToaster />);
      switchBrainScope({ brainPath: null });
      showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
      expect(oldScope.aborted).toBe(true);
      await act(async () => {
        await deletion;
      });

      expect({
        requests: writes.map(({ origin, path }) => ({ origin, path })),
        toasts: shownNotices(),
      }).toEqual({
        requests: [{ origin: ATLAS_SERVER, path: SOURCE_DELETE }],
        toasts: [
          {
            type: null,
            title: 'Moved 0 of 2 items in Atlas to the Trash',
            description: 'The other one was not moved. One more could not be confirmed.',
          },
        ],
      });
    });
  }

  test.each([
    { reading: 'online', online: true },
    { reading: 'offline', online: false },
  ])(
    'a two-page move to the Trash cut during its first request says nothing went to the Trash in that brain, and one could not be confirmed, while the browser reads $reading',
    async ({ online }) => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
      setDeleteUndo(true);
      onTestFinished(() => __resetContentTrashForTests());
      held = { action: 'delete', count: 1 };
      model.selectedPaths = ['notes/source.md', 'notes/other.md'];
      await renderTree();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Move 2 items to the Trash' }));
      const confirm = await waitFor(() => issued(deleteConfirmation?.onDelete));
      void confirm();
      await waitFor(() => expect(sentActions('delete')).toHaveLength(1));

      act(() => {
        switchBrainScope({ brainPath: null });
        showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
      });

      await waitFor(() => expect(shownNotices()).toHaveLength(1));
      expect(shownNotices()).toEqual([
        {
          type: null,
          title: 'Moved 0 of 2 items in Atlas to the Trash',
          description: 'The other one was not moved. One more could not be confirmed.',
        },
      ]);
      expect(writes.every((write) => write.origin === ATLAS_SERVER)).toBe(true);
    },
  );

  test('a two-page move to the Trash cut while it waits for an earlier move to the Trash says nothing went to the Trash in that brain and sends nothing to the next brain', async () => {
    setDeleteUndo(true);
    onTestFinished(() => __resetContentTrashForTests());
    held = { action: 'delete', count: 1 };
    model.selectedPaths = ['notes/source.md'];
    await renderTree();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }));
    const confirmFirst = await waitFor(() => issued(deleteConfirmation?.onDelete));
    model.selectedPaths = ['notes/source.md', 'notes/other.md'];
    deleteConfirmation = null;
    void confirmFirst();
    await waitFor(() => expect(sentActions('delete')).toHaveLength(1));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Move 2 items to the Trash' }),
    );
    const confirmBoth = await waitFor(() => issued(deleteConfirmation?.onDelete));
    void confirmBoth();

    act(() => {
      switchBrainScope({ brainPath: null });
      showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
    });

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      { type: null, title: 'Nothing in Atlas was moved to the Trash.', description: null },
    ]);
    expect(writes.map(({ origin, path }) => ({ origin, path }))).toEqual([
      { origin: ATLAS_SERVER, path: SOURCE_DELETE },
    ]);
  });

  test('a two-page delete cut while its second request is out says one went to the Trash in that brain, and one could not be confirmed', async () => {
    held = { action: 'delete', count: 2 };
    await deleteBothSelectedPages();
    await waitFor(() => expect(sentActions('delete')).toHaveLength(2));

    act(() => {
      switchBrainScope({ brainPath: null });
      showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
    });

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: null,
        title: 'Moved 1 of 2 items in Atlas to the Trash',
        description: 'One more could not be confirmed.',
      },
    ]);
    expect(writes.every((write) => write.origin === ATLAS_SERVER)).toBe(true);
  });

  test('a two-page move cut while its second request is out says one moved in that brain, and one could not be confirmed', async () => {
    held = { action: 'move', count: 2 };
    await renderTree();
    dropBothPagesIntoArchive();
    await waitFor(() => expect(sentActions('move')).toHaveLength(2));

    act(() => {
      switchBrainScope({ brainPath: null });
      showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
    });

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: null,
          title: 'Moved 1 of 2 items in Atlas',
          description: 'One more could not be confirmed.',
        },
      ]),
    );
    expect(writes.every((write) => write.origin === ATLAS_SERVER)).toBe(true);
  });
});

test('a bulk skill delete cut during its second request reports the confirmed count in the old brain', async ({
  onTestFinished,
}) => {
  const skillsPath = `/v1/brains/${ATLAS}/skills`;
  const secondSignal = Promise.withResolvers<AbortSignal | null | undefined>();
  const secondReply = Promise.withResolvers<void>();
  onTestFinished(() => secondReply.resolve());
  installLocalWindow((target, init) => {
    if (init.method !== 'DELETE' || !target.pathname.startsWith(`${skillsPath}/`)) {
      throw new Error(`Unexpected request ${init.method} ${target}`);
    }
    if (target.pathname === `${skillsPath}/beta`) {
      secondSignal.resolve(init.signal);
      return secondReply.promise.then(() => {
        init.signal?.throwIfAborted();
        return Response.json({ existed: true, warnings: [] });
      });
    }
    return Response.json({ existed: true, warnings: [] });
  });

  const view = renderWithI18n(
    <>
      <SkillBulkDeleteDialog
        skills={['alpha', 'beta', 'gamma'].map((name) => ({
          name,
          scope: 'project',
          path: `.claude/skills/${name}/SKILL.md`,
          hosts: ['claude'],
          installed: true,
        }))}
        onOpenChange={() => {}}
        onDeleted={() => {}}
      />
      <BaseToaster />
    </>,
  );
  const oldScope = getBrainScopeSignal();
  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(sentWrites(`${skillsPath}/beta`)).toHaveLength(1));
  const requestSignal = await secondSignal.promise;
  expect(writes.map(({ path }) => path)).toEqual([`${skillsPath}/alpha`, `${skillsPath}/beta`]);

  view.rerender(<BaseToaster />);
  switchBrainScope({ brainPath: null });
  showLocalBrain(BINDER, BINDER_SERVER, 'Binder');
  expect(oldScope.aborted).toBe(true);
  await act(async () => {
    secondReply.resolve();
  });

  await waitFor(() =>
    expect({
      requestAborted: requestSignal?.aborted === true,
      targets: writes.map(({ path }) => path),
      toasts: shownNotices(),
    }).toEqual({
      requestAborted: true,
      targets: [`${skillsPath}/alpha`, `${skillsPath}/beta`],
      toasts: [
        {
          type: null,
          title: 'Deleted 1 of 3 skills in Atlas',
          description: 'The other one was not deleted. One more could not be confirmed.',
        },
      ],
    }),
  );
});

expectPageListDoublesToConform('usePageList');
