import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import type {
  CloudAssetWriteResult,
  CloudAssetWriteTarget,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import {
  createElement,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { assetBytes, lifecycleCloud } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  dismissUploadsStoppedOnLeave,
  useUploadsStoppedOnLeave,
} from '@/editor/image-upload/cloud-upload-queue';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState, getCloudFolderState } from '@/lib/cloud-folder-state';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { _resetLocalRender } from '@/lib/local-render';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { _resetSyncedFolder } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

const BRAIN_ID = '0195ca00-0000-7000-8000-0000000000d1';
const CLOUD_SERVER = 'https://cloud.example';
const BRAIN_URL = `${CLOUD_SERVER}/brains/${BRAIN_ID}`;
const ROW_PATH = 'notes/source.mdx';
const FIRST_LISTING_TIMEOUT_MS = 10_000;
const POPULATED_DOCUMENTS: readonly DocumentListEntry[] = [
  {
    kind: 'folder',
    path: 'notes',
    size: 0,
    modified: '2026-05-18T00:00:00.000Z',
    docExt: '',
    isSymlink: false,
    targetPath: null,
  },
  {
    kind: 'document',
    documentPath: 'notes/source.mdx',
    docExt: '.mdx',
    isSymlink: false,
    targetPath: null,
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
  listeners = new Set<() => void>();
  startRenaming = vi.fn(() => {});
  notify() {
    for (const listener of this.listeners) listener();
  }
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
    this.notify();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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

const model = new StubModel();

function PierreTreeShadowRow() {
  const hostRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    if (shadow.childElementCount > 0) return;
    const row = document.createElement('div');
    row.dataset.itemPath = ROW_PATH;
    row.dataset.itemType = 'file';
    shadow.append(row);
  }, []);
  return createElement('ok-file-tree', { ref: hostRef });
}

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: null,
      activeTarget: null,
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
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
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ addPage: () => {} }),
  };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
  };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
  };
});
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuItem: PassThrough,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: PassThrough,
    DropdownMenuSubTrigger: PassThrough,
    DropdownMenuTrigger: PassThrough,
  };
});
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: () => null,
  };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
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
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      header,
      onClickCapture,
      'data-state': state,
    }: {
      header?: ReactNode;
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
      'data-state'?: string;
    }) => (
      <div
        data-testid="fake-pierre-tree"
        role="tree"
        data-state={state}
        onClickCapture={onClickCapture}
      >
        {header}
        <PierreTreeShadowRow />
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

interface DesktopWriteCall {
  readonly file: File;
  readonly target: CloudAssetWriteTarget;
}

interface DesktopCloudWindow {
  readonly writes: DesktopWriteCall[];
  answer(result: CloudAssetWriteResult): void;
  failFolderStateReads(error: Error): void;
  folderStateReads(): number;
}

function boundFolderState(): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/someone/Knowledge',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 0,
  };
}

function openDesktopCloudWindow(options: { readonly bound: boolean }): DesktopCloudWindow {
  const writes: DesktopWriteCall[] = [];
  let answer: (call: DesktopWriteCall) => CloudAssetWriteResult = (call) => ({
    ok: true,
    path: call.target.folder ? `${call.target.folder}/${call.file.name}` : call.file.name,
    deduped: false,
  });
  let folderStateFailure: Error | null = null;
  let folderStateReads = 0;
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: {},
      cloud: {
        getFolderState: async ({ projectUrl: brainUrl }: { projectUrl: string }) => {
          folderStateReads += 1;
          if (folderStateFailure !== null) throw folderStateFailure;
          return options.bound && brainUrl === BRAIN_URL ? boundFolderState() : null;
        },
        onFolderState: () => () => {},
        onAssetStatus: () => () => {},
        assetStatusSeed: async () => [],
        backgroundHost: {
          status: async () => 'running',
          onStatus: () => () => {},
        },
        writeAsset: async (file: File, target: CloudAssetWriteTarget) => {
          const call = { file, target };
          writes.push(call);
          return answer(call);
        },
      },
    },
  });
  const server = issued(parseCloudServer(CLOUD_SERVER));
  const shown = {
    brain: {
      host: 'cloud',
      account: { server, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Knowledge',
  } as const;
  enterBrain(shown);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  noteAppliedReport({ kind: 'brain', ...shown });
  setBrowserBrainId(BRAIN_ID);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  return {
    writes,
    answer(result) {
      answer = () => result;
    },
    failFolderStateReads(error) {
      folderStateFailure = error;
    },
    folderStateReads: () => folderStateReads,
  };
}

let endpoint: LocalEndpointStandIn;
let listedDocuments: readonly DocumentListEntry[] = [];

function serveBrainListing(): void {
  endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  const listing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, listedDocuments);
  };
  endpoint.answerCloud('brains.files.list', listing);
  endpoint.answerCloud('brains.folders.revisions.get', listing);
}

function windowUploadRequests(): string[] {
  return endpoint.requests
    .map((request) => request.url.pathname)
    .filter((pathname) => pathname.includes('/uploads'));
}

function photoFile(name: string): File {
  return new File([assetBytes('png')], name, { type: 'image/png' });
}

function externalFileDataTransfer(files: readonly File[]) {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function renderTree(): void {
  renderWithPersonalSettings(
    <>
      <FileTree />
      <BaseToaster />
    </>,
  );
}

async function renderEmptyTree(): Promise<HTMLElement> {
  listedDocuments = [];
  renderTree();
  return await screen.findByRole(
    'region',
    { name: 'File drop zone' },
    { timeout: FIRST_LISTING_TIMEOUT_MS },
  );
}

async function renderPopulatedTree(): Promise<HTMLElement> {
  listedDocuments = POPULATED_DOCUMENTS;
  renderTree();
  await screen.findByTestId('fake-pierre-tree', {}, { timeout: FIRST_LISTING_TIMEOUT_MS });
  let row!: HTMLElement;
  await waitFor(() => {
    const found = document
      .querySelector('ok-file-tree')
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${ROW_PATH}"]`);
    if (!found) throw new Error('tree shadow row not rendered');
    row = found;
  });
  return row;
}

function drop(target: HTMLElement, files: readonly File[]): void {
  target.dispatchEvent(
    new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      composed: true,
      dataTransfer: externalFileDataTransfer(files),
    }),
  );
}

async function folderStateReadAs(bound: boolean): Promise<void> {
  await waitFor(() =>
    expect(getCloudFolderState(BRAIN_URL)?.folder ?? null).toBe(
      bound ? '/Users/someone/Knowledge' : null,
    ),
  );
}

function rootWrite(file: File): DesktopWriteCall {
  return {
    file,
    target: {
      projectUrl: BRAIN_URL,
      parentPath: file.name,
      linksPage: false,
      placement: 'parent_dir',
      folder: '',
      uploadLimits: CLOUD_UPLOAD_LIMITS,
    },
  };
}

beforeEach(() => {
  _resetSyncedFolder();
  _resetCloudFolderState();
  _resetAssetUploadStatus();
  _resetLocalRender();
  model.items.clear();
  model.listeners.clear();
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveBrainListing();
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  _resetSyncedFolder();
  _resetCloudFolderState();
  _resetAppliedWindowView();
  _resetAssetUploadStatus();
  _resetLocalRender();
  __resetFileOpsCapabilityStoreForTests();
  vi.restoreAllMocks();
});

describe('FileTree external file drop in a Desktop window showing a Cloud brain', () => {
  test('a two-file drop that finishes after a brain change names the Cloud brain that received it', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const cloud = issued(window.okDesktop?.cloud);
    const writeAsset = cloud.writeAsset;
    const reply = Promise.withResolvers<void>();
    onTestFinished(() => reply.resolve());
    vi.spyOn(cloud, 'writeAsset').mockImplementation(async (file, target) => {
      const result = await writeAsset(file, target);
      await reply.promise;
      return result;
    });

    const dropZone = await renderEmptyTree();
    const first = photoFile('first.png');
    const second = photoFile('second.png');
    drop(dropZone, [first, second]);
    await waitFor(() => expect(host.writes).toEqual([rootWrite(first), rootWrite(second)]));
    expect(shownNotices()).toEqual([]);

    const previous = getShownBrain();
    if (previous?.kind !== 'cloud') expect.unreachable('the drop started in a Cloud brain');
    switchBrainScope({ brainPath: null });
    enterBrain({
      brain: {
        ...previous.brain,
        brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d2')),
      },
      name: 'Binder',
    });
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    expect(getShownBrain()).toMatchObject({ kind: 'cloud', name: 'Binder' });
    reply.resolve();

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: 'success',
        title: 'Added 2 files to Knowledge',
        description: 'Brain root',
      },
    ]);
  });

  test('with a bound folder hands an empty-tree drop to the Desktop write call at the brain root', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const file = photoFile('photo.png');

    drop(dropZone, [file]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added one file',
        description: 'Brain root',
      }),
    );
    expect(host.writes).toEqual([rootWrite(file)]);
    expect(windowUploadRequests()).toEqual([]);
    expect(shownNotices().filter((shown) => shown.type === 'error')).toEqual([]);
  });

  test('with a bound folder hands a row drop to the Desktop write call in its drop-target folder', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const row = await renderPopulatedTree();
    await folderStateReadAs(true);
    const first = photoFile('a.png');
    const second = photoFile('b.png');

    drop(row, [first, second]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added 2 files',
        description: 'notes',
      }),
    );
    expect(host.writes).toEqual([
      {
        file: first,
        target: {
          projectUrl: BRAIN_URL,
          parentPath: 'notes/a.png',
          linksPage: false,
          placement: 'parent_dir',
          folder: 'notes',
          uploadLimits: CLOUD_UPLOAD_LIMITS,
        },
      },
      {
        file: second,
        target: {
          projectUrl: BRAIN_URL,
          parentPath: 'notes/b.png',
          linksPage: false,
          placement: 'parent_dir',
          folder: 'notes',
          uploadLimits: CLOUD_UPLOAD_LIMITS,
        },
      },
    ]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('with a bound folder reports a refusal in today’s copy under the file name', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);

    drop(dropZone, [photoFile('photo.png')]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'error',
        title: 'The file could not be saved. Try again.',
        description: 'photo.png',
      }),
    );
    expect(shownNotices().filter((shown) => shown.type === 'success')).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('with a bound folder says a dropped folder cannot be dropped, under the folder name', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'not-a-file' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);

    drop(dropZone, [new File([], 'Bases')]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'error',
        title: "Folders can't be dropped here. Drop the files inside the folder instead.",
        description: 'Bases',
      }),
    );
    expect(shownNotices().filter((shown) => shown.type === 'success')).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('with a bound folder says a same-bytes file already at that name is already there and fails nothing', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: true, path: 'photo.png', deduped: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);

    drop(dropZone, [photoFile('photo.png')]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'info',
        title: 'Already in this folder',
        description: 'photo.png',
      }),
    );
    expect(shownNotices().filter((shown) => shown.type !== 'info')).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(windowUploadRequests()).toEqual([]);
  });

  test('a window that cannot read its folder state still hands the drop to the Desktop write call and never uploads it itself', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.failFolderStateReads(new Error('the folder-state handler is gone'));
    const file = photoFile('photo.png');
    const dropZone = await renderEmptyTree();
    await waitFor(() => expect(host.folderStateReads()).toBeGreaterThan(0));

    drop(dropZone, [file]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added one file',
        description: 'Brain root',
      }),
    );
    expect(host.writes.map((call) => call.file)).toEqual([file]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('without a bound folder hands the drop to the Desktop write call to stage, and never uploads it from the window', async () => {
    const host = openDesktopCloudWindow({ bound: false });
    const file = photoFile('photo.png');
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(false);

    drop(dropZone, [file]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added one file',
        description: 'Brain root',
      }),
    );
    expect(host.writes).toEqual([rootWrite(file)]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('without a bound folder, a write call refused because the account is signed out says so and uploads nothing from the window', async () => {
    const host = openDesktopCloudWindow({ bound: false });
    host.answer({ ok: false, reason: 'staging-unavailable' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(false);

    drop(dropZone, [photoFile('photo.png')]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'error',
        title: "You're signed out of this brain. Sign in again to reconnect.",
        description: 'photo.png',
      }),
    );
    expect(shownNotices().filter((shown) => shown.type === 'success')).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });
});

describe('FileTree external file drop in a Desktop window showing a brain on this computer', () => {
  const ATLAS = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
  const BINDER = issued(parseDeviceBrainId('6fa459ea-ee8a-4ca4-894e-db77e160355e'));
  const ATLAS_SERVER = 'http://127.0.0.1:4242';
  const BINDER_SERVER = 'http://127.0.0.1:4343';

  function showLocalBrain(brainId: typeof ATLAS, server: string, name: string): void {
    switchBrainScope({ brainPath: localBrainPath(brainId) });
    enterListedBrain({
      brain: { host: 'device', brainId },
      server,
      name,
      folder: `/Users/someone/${name}`,
    });
  }

  test('showing another brain mid-drop stops the drop in the brain it was dropped on and sends the other brain nothing', async () => {
    const localEndpoint = createLocalEndpointStandIn();
    const atlas = lifecycleCloud({ folder: 'notes' });
    const partsHeld = Promise.withResolvers<void>();
    onTestFinished(() => partsHeld.resolve());
    const uploads: string[] = [];
    const partSignals: (AbortSignal | null | undefined)[] = [];
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
        ...localEndpoint.inputs,
        fetch: async (url, init) => {
          const target = new URL(url);
          if (target.origin !== ATLAS_SERVER && target.origin !== BINDER_SERVER)
            return localEndpoint.inputs.fetch(url, init);
          if (target.pathname.includes('/uploads')) {
            uploads.push(`${init.method ?? 'GET'} ${target.origin}${target.pathname}`);
            if (target.origin === BINDER_SERVER) return new Response(null, { status: 404 });
            if (init.method === 'PUT') {
              partSignals.push(init.signal);
              await partsHeld.promise;
            }
            return atlas.fetch(url, init);
          }
          const body = typeof init.body === 'string' ? init.body : undefined;
          return namespaceListingResponse(
            issued(parseNamespaceRequest(url, { body })),
            listedDocuments,
          );
        },
        backgroundHost: { status: async () => null, onStatus: () => () => undefined },
      }),
    );
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { platform: 'darwin', windowKind: 'main', config: {} },
    });
    showLocalBrain(ATLAS, ATLAS_SERVER, 'atlas');
    const row = await renderPopulatedTree();

    drop(row, [photoFile('first.png'), photoFile('second.png'), photoFile('third.png')]);
    await waitFor(() =>
      expect(uploads.filter((sent) => sent.startsWith('PUT')).length).toBeGreaterThan(0),
    );
    const stopped = renderHook(() => useUploadsStoppedOnLeave());
    onTestFinished(() => dismissUploadsStoppedOnLeave());
    showLocalBrain(BINDER, BINDER_SERVER, 'binder');
    partsHeld.resolve();

    await waitFor(() => expect(stopped.result.current).toBe(true));
    expect(uploads.filter((sent) => sent.includes(BINDER_SERVER))).toEqual([]);
    expect(partSignals.every((signal) => signal?.aborted)).toBe(true);
  });
});
