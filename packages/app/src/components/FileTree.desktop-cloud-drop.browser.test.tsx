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
import { CLOUD_UPLOAD_LIMITS, sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import {
  createElement,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import {
  dirEntry,
  fileEntry,
  unreadableFileEntry,
} from '@/components/external-drop-entries.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import {
  assetBytes,
  completedUploadAnswer,
  createdUploadAnswer,
  lifecycleCloud,
  testUploadId,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  dismissUploadsStoppedOnLeave,
  useUploadsStoppedOnLeave,
} from '@/editor/image-upload/cloud-upload-queue';
import { dynamicActivate } from '@/lib/activate-locale';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState, getCloudFolderState } from '@/lib/cloud-folder-state';
import {
  __resetContentTrashForTests,
  recordFileOp,
  setContentTrashRetentionDays,
  undoOrRedoFileOp,
} from '@/lib/content-trash';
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
import { emitFileTreeMenuActionRename } from '@/lib/file-tree-menu-action-events';
import { _resetLocalRender } from '@/lib/local-render';
import { brainNameOf } from '@/lib/shown-brain-listing';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { _resetSyncedFolder } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { __resetUploadLimitsForTests, setUploadLimits } from '@/lib/upload-limits-store';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import {
  fileDeletedAnswer,
  fileMovedAnswer,
  fixtureId,
  fixtureLookupAnswer,
  namespaceListingResponse,
  parseFileActionRequest,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';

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
let listingRequests: string[] = [];

function serveBrainListing(): void {
  endpoint = createLocalEndpointStandIn();
  listingRequests = [];
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  const listing = async (request: Request) => {
    listingRequests.push(request.url);
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, listedDocuments);
  };
  endpoint.answerCloud('brains.files.list', listing);
  endpoint.answerCloud('brains.folders.revisions.get', listing);
}

function requestsBeyondListing(brainId: string): string[] {
  const listed = [...listingRequests];
  return endpoint.requests.flatMap((request) => {
    if (!request.url.pathname.includes(brainId)) return [];
    const at = listed.indexOf(request.url.href);
    if (at !== -1) {
      listed.splice(at, 1);
      return [];
    }
    return [`${request.method} ${request.url.pathname}`];
  });
}

function windowUploadRequests(): string[] {
  return endpoint.requests
    .map((request) => request.url.pathname)
    .filter((pathname) => pathname.includes('/uploads'));
}

const MIB = 1024 * 1024;

function sizedFile(name: string, size: number): File {
  const file = new File([], name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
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

async function renderPopulatedTree(
  documents: readonly DocumentListEntry[] = POPULATED_DOCUMENTS,
): Promise<HTMLElement> {
  listedDocuments = documents;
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

function dropWithFolders(
  target: HTMLElement,
  folders: readonly FileSystemDirectoryEntry[],
  files: readonly File[],
): void {
  const byName = new Map(folders.map((folder) => [folder.name, folder]));
  vi.spyOn(DataTransferItem.prototype, 'webkitGetAsEntry').mockImplementation(function (
    this: DataTransferItem,
  ) {
    return byName.get(this.getAsFile()?.name ?? '') ?? null;
  });
  drop(target, [...folders.map((folder) => new File([], folder.name)), ...files]);
}

function writtenDestinations(writes: readonly DesktopWriteCall[]) {
  return writes
    .map(({ file, target }) => ({
      name: file.name,
      folder: target.folder,
      parentPath: target.parentPath,
    }))
    .sort((left, right) => (left.parentPath < right.parentPath ? -1 : 1));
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

const heldUntilTeardown: Array<() => void> = [];

function releaseAtTeardown(release: () => void) {
  heldUntilTeardown.push(release);
}

beforeEach(() => {
  toast.clearAll();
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
  for (const release of heldUntilTeardown.splice(0)) release();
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
    releaseAtTeardown(() => reply.resolve());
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

  test('a dropped folder lands each nested file in the same folders under the drop target, beside a loose file', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const row = await renderPopulatedTree();
    await folderStateReadAs(true);
    const cover = photoFile('cover.png');
    const nested = photoFile('a.png');
    const loose = photoFile('loose.png');
    const photos = dirEntry('Photos', [fileEntry(cover), dirEntry('2024', [fileEntry(nested)])]);

    dropWithFolders(row, [photos], [loose]);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added 3 files',
        description: 'notes',
      }),
    );
    expect(writtenDestinations(host.writes)).toEqual([
      { name: 'a.png', folder: 'notes/Photos/2024', parentPath: 'notes/Photos/2024/a.png' },
      { name: 'cover.png', folder: 'notes/Photos', parentPath: 'notes/Photos/cover.png' },
      { name: 'loose.png', folder: 'notes', parentPath: 'notes/loose.png' },
    ]);
    const fileWrittenTo = (parentPath: string) =>
      host.writes.find(({ target }) => target.parentPath === parentPath)?.file;
    expect(fileWrittenTo('notes/Photos/2024/a.png')).toBe(nested);
    expect(fileWrittenTo('notes/Photos/cover.png')).toBe(cover);
    expect(fileWrittenTo('notes/loose.png')).toBe(loose);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('renaming the drop-target folder while a dropped folder is still being read waits until the dropped files are written', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const cloud = issued(window.okDesktop?.cloud);
    const writeAsset = cloud.writeAsset;
    const reply = Promise.withResolvers<void>();
    releaseAtTeardown(() => reply.resolve());
    const answeredWrites: string[] = [];
    vi.spyOn(cloud, 'writeAsset').mockImplementation(async (file, target) => {
      const result = await writeAsset(file, target);
      await reply.promise;
      answeredWrites.push(target.parentPath);
      return result;
    });
    const answeredWritesAtRename: string[][] = [];
    endpoint.answerCloud('brains.folders.move', async (request) => {
      answeredWritesAtRename.push([...answeredWrites]);
      const body = (await request.json()) as { path: string };
      return fileMovedAnswer({ kind: 'folder', id: fixtureId('folder', 'notes') }, body.path, {
        moved: [],
      });
    });
    const row = await renderPopulatedTree();
    await folderStateReadAs(true);
    const reading = Promise.withResolvers<void>();
    const trip = dirEntry('Trip', [fileEntry(photoFile('plan.png'))], {
      readsAfter: reading.promise,
    });

    dropWithFolders(row, [trip], []);
    emitFileTreeMenuActionRename(
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      'archive',
    );
    reading.resolve();
    await waitFor(() =>
      expect(host.writes.map(({ target }) => target.parentPath)).toEqual(['notes/Trip/plan.png']),
    );
    reply.resolve();

    await waitFor(() => expect(answeredWritesAtRename).toHaveLength(1));
    expect(answeredWritesAtRename).toEqual([['notes/Trip/plan.png']]);
  });

  test('renaming the drop-target folder while a dropped folder uploads from the window waits until the upload has finished', async () => {
    openDesktopCloudWindow({ bound: false });
    Reflect.deleteProperty(
      window.okDesktop?.cloud ?? expect.unreachable('the window has a Desktop cloud bridge'),
      'writeAsset',
    );
    const uploadId = testUploadId('u7');
    const createArrived = Promise.withResolvers<void>();
    const createAnswer = Promise.withResolvers<void>();
    releaseAtTeardown(() => createAnswer.resolve());
    const completedUploads: string[] = [];
    const completedUploadsAtRename: string[][] = [];
    let stored = new Uint8Array();
    endpoint.answerCloud('brains.uploads.create', async (request) => {
      const { size } = (await request.json()) as { size: number };
      createArrived.resolve();
      await createAnswer.promise;
      return Response.json(
        createdUploadAnswer(uploadId, { path: 'notes/Trip/plan.png', name: 'plan.png', size }),
        { status: 201 },
      );
    });
    endpoint.answerUpload('part', async (request) => {
      stored = new Uint8Array(await request.arrayBuffer());
      return { partNumber: 1, size: stored.byteLength };
    });
    endpoint.answerCloud('brains.uploads.complete', async () => {
      completedUploads.push('notes/Trip/plan.png');
      return completedUploadAnswer(uploadId, {
        path: 'notes/Trip/plan.png',
        name: 'plan.png',
        size: stored.byteLength,
        etag: '"sha256-etag"',
        digest: { kind: 'sha256', value: await sha256Hex(stored) },
      });
    });
    endpoint.answerCloud('brains.folders.move', async (request) => {
      completedUploadsAtRename.push([...completedUploads]);
      const body = (await request.json()) as { path: string };
      return fileMovedAnswer({ kind: 'folder', id: fixtureId('folder', 'notes') }, body.path, {
        moved: [],
      });
    });
    const row = await renderPopulatedTree();
    const reading = Promise.withResolvers<void>();
    const trip = dirEntry('Trip', [fileEntry(photoFile('plan.png'))], {
      readsAfter: reading.promise,
    });

    dropWithFolders(row, [trip], []);
    emitFileTreeMenuActionRename(
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      'archive',
    );
    reading.resolve();
    await createArrived.promise;
    createAnswer.resolve();

    await waitFor(() => expect(completedUploadsAtRename).toHaveLength(1));
    expect(completedUploadsAtRename).toEqual([['notes/Trip/plan.png']]);
  });

  test('undoing the creation of the drop-target folder while a dropped folder uploads from the window deletes the folder only after the upload has finished', async () => {
    openDesktopCloudWindow({ bound: false });
    Reflect.deleteProperty(
      window.okDesktop?.cloud ?? expect.unreachable('the window has a Desktop cloud bridge'),
      'writeAsset',
    );
    const uploadId = testUploadId('u8');
    const createArrived = Promise.withResolvers<void>();
    const createAnswer = Promise.withResolvers<void>();
    releaseAtTeardown(() => createAnswer.resolve());
    let stored = new Uint8Array();
    endpoint.answerCloud('brains.uploads.create', async (request) => {
      const { size } = (await request.json()) as { size: number };
      createArrived.resolve();
      await createAnswer.promise;
      return Response.json(
        createdUploadAnswer(uploadId, { path: 'notes/Trip/plan.png', name: 'plan.png', size }),
        { status: 201 },
      );
    });
    endpoint.answerUpload('part', async (request) => {
      stored = new Uint8Array(await request.arrayBuffer());
      return { partNumber: 1, size: stored.byteLength };
    });
    const completedUploads: string[] = [];
    const completedUploadsAtDelete: string[][] = [];
    endpoint.answerCloud('brains.uploads.complete', async () => {
      completedUploads.push('notes/Trip/plan.png');
      return completedUploadAnswer(uploadId, {
        path: 'notes/Trip/plan.png',
        name: 'plan.png',
        size: stored.byteLength,
        etag: '"sha256-etag"',
        digest: { kind: 'sha256', value: await sha256Hex(stored) },
      });
    });
    endpoint.answerCloud('brains.folders.delete', () => {
      completedUploadsAtDelete.push([...completedUploads]);
      return fileDeletedAnswer(
        { kind: 'folder', id: fixtureId('folder', 'notes'), path: 'notes' },
        null,
      );
    });
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
    onTestFinished(() => __resetContentTrashForTests());
    const row = await renderPopulatedTree();
    recordFileOp({
      kind: 'create',
      label: 'notes',
      place: { in: 'tree', items: [{ kind: 'folder', path: 'notes' }] },
    });
    const reading = Promise.withResolvers<void>();
    const trip = dirEntry('Trip', [fileEntry(photoFile('plan.png'))], {
      readsAfter: reading.promise,
    });

    dropWithFolders(row, [trip], []);
    void undoOrRedoFileOp('undo');
    reading.resolve();
    await createArrived.promise;
    createAnswer.resolve();

    await waitFor(() => expect(completedUploadsAtDelete).toHaveLength(1));
    expect(completedUploadsAtDelete).toEqual([['notes/Trip/plan.png']]);
  });

  test('a folder dropped while a folder of the same name is being renamed is written once the rename finishes', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const renameArrived = Promise.withResolvers<void>();
    const renameAnswer = Promise.withResolvers<void>();
    releaseAtTeardown(() => renameAnswer.resolve());
    const writesBeforeRenameAnswered: string[][] = [];
    endpoint.answerCloud(
      'brains.folders.lookup',
      (request) =>
        fixtureLookupAnswer(request.url, { method: request.method }, () => true) ??
        new Response(null, { status: 404 }),
    );
    endpoint.answerCloud('brains.folders.move', async (request) => {
      renameArrived.resolve();
      await renameAnswer.promise;
      writesBeforeRenameAnswered.push(host.writes.map(({ target }) => target.parentPath));
      const body = (await request.json()) as { path: string };
      return fileMovedAnswer({ kind: 'folder', id: fixtureId('folder', 'notes/Trip') }, body.path, {
        moved: [],
      });
    });
    const row = await renderPopulatedTree([
      ...POPULATED_DOCUMENTS,
      {
        kind: 'folder',
        path: 'notes/Trip',
        size: 0,
        modified: '2026-05-18T00:00:00.000Z',
        docExt: '',
        isSymlink: false,
        targetPath: null,
      },
    ]);
    await folderStateReadAs(true);
    emitFileTreeMenuActionRename(
      { kind: 'folder', target: 'notes/Trip', folderPath: 'notes/Trip' },
      'Archive',
    );
    await renameArrived.promise;

    dropWithFolders(row, [dirEntry('Trip', [fileEntry(photoFile('new.png'))])], []);
    renameAnswer.resolve();

    await waitFor(() =>
      expect(host.writes.map(({ target }) => target.parentPath)).toEqual(['notes/Trip/new.png']),
    );
    expect(writesBeforeRenameAnswered).toEqual([[]]);
  });

  test('a folder dropped onto a folder whose rename is still in flight adds nothing and says so', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const renameArrived = Promise.withResolvers<void>();
    const renameAnswer = Promise.withResolvers<void>();
    releaseAtTeardown(() => renameAnswer.resolve());
    endpoint.answerCloud('brains.folders.move', async (request) => {
      renameArrived.resolve();
      await renameAnswer.promise;
      const body = (await request.json()) as { path: string };
      return fileMovedAnswer({ kind: 'folder', id: fixtureId('folder', 'notes') }, body.path, {
        moved: [],
      });
    });
    const row = await renderPopulatedTree();
    await folderStateReadAs(true);
    emitFileTreeMenuActionRename(
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      'archive',
    );
    await renameArrived.promise;

    dropWithFolders(row, [dirEntry('Trip', [fileEntry(photoFile('plan.png'))])], []);

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'That folder is busy',
        description:
          'Nothing was added. Drop again once the current change to this folder finishes.',
      },
    ]);
    renameAnswer.resolve();
    expect(host.writes).toEqual([]);
  });

  test('a folder dropped on the empty tree lands under the brain root with its folder kept', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);

    dropWithFolders(dropZone, [dirEntry('Photos', [fileEntry(photoFile('cover.png'))])], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added one file',
        description: 'Brain root',
      }),
    );
    expect(writtenDestinations(host.writes)).toEqual([
      { name: 'cover.png', folder: 'Photos', parentPath: 'Photos/cover.png' },
    ]);
  });

  test('a folder drop of 101 files adds nothing and says it held more than the limit', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const notes = Array.from({ length: 101 }, (_, index) =>
      fileEntry(new File(['x'], `note-${index}.md`)),
    );

    dropWithFolders(dropZone, [dirEntry('Notes', notes)], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: 'Too many files to add at once' }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Too many files to add at once',
        description:
          'Nothing was added. This drop has more than 100 files, and drops are limited to 100 files and 500 MiB. To add a bigger folder, use Folder sync.',
      },
    ]);
    expect(host.writes).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test.each([
    { held: 'one file', entries: () => [fileEntry(photoFile('plan.png'))] },
    {
      held: '101 files',
      entries: () =>
        Array.from({ length: 101 }, (_, index) => fileEntry(new File(['x'], `note-${index}.md`))),
    },
  ])(
    'a folder drop of $held whose brain closes while the folder is still being read adds nothing and says so for the brain it was dropped on',
    async ({ entries }) => {
      const host = openDesktopCloudWindow({ bound: true });
      const dropZone = await renderEmptyTree();
      await folderStateReadAs(true);
      const reading = Promise.withResolvers<void>();
      releaseAtTeardown(() => reading.resolve());
      let reads = 0;
      const trip = dirEntry('Trip', entries(), {
        readsAfter: reading.promise,
        onRead: () => {
          reads += 1;
        },
      });

      dropWithFolders(dropZone, [trip], []);
      await waitFor(() => expect(reads).toBeGreaterThan(0));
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
      reading.resolve();

      await waitFor(() => expect(shownNotices()).toHaveLength(1));
      expect(shownNotices()).toEqual([
        expect.objectContaining({ title: 'No files were added to Knowledge.' }),
      ]);
      expect(host.writes).toEqual([]);
      expect(windowUploadRequests()).toEqual([]);
    },
  );

  test('a folder drop one byte over 500 MiB in total adds nothing and states the limit in the current language', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const clips = [
      ...Array.from({ length: 5 }, (_, index) =>
        fileEntry(sizedFile(`clip-${index}.mov`, 100 * MIB)),
      ),
      fileEntry(sizedFile('clip-5.mov', 1)),
    ];

    dropWithFolders(dropZone, [dirEntry('Clips', clips)], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: 'Too much to add at once' }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Too much to add at once',
        description:
          'Nothing was added. Drops are limited to 100 files and 500 MiB. To add a bigger folder, use Folder sync.',
      },
    ]);
    expect(host.writes).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('fr'));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Trop de données à ajouter en une fois',
        description: expect.stringMatching(
          /^Rien n’a été ajouté\. Un dépôt est limité à 100 fichiers et 500\sMio\. /u,
        ),
      },
    ]);
  });

  test('a folder drop that holds only dot-named items adds nothing and says there was nothing to add', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);

    dropWithFolders(
      dropZone,
      [
        dirEntry('Trip', [
          fileEntry(new File(['x'], '.DS_Store')),
          dirEntry('.git', [fileEntry(new File(['x'], 'HEAD'))]),
        ]),
      ],
      [],
    );

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: 'info',
        title: 'No files to add',
        description: 'Files and folders whose names start with “.” are skipped.',
      },
    ]);
    expect(host.writes).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('a folder drop holding a file over an advertised upload limit below the default names that limit and adds nothing', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    onTestFinished(__resetUploadLimitsForTests);
    setUploadLimits({ ...CLOUD_UPLOAD_LIMITS, maxSize: 64 * MIB });
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      fileEntry(sizedFile('raw.mov', 65 * MIB)),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({
          title: 'Photos/raw.mov is larger than the 64 MiB upload limit.',
        }),
      ),
    );
    expect(host.writes).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);
  });

  test('a folder drop holding one file over the upload limit adds nothing and names that file by its path in the drop in the current language', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      fileEntry(sizedFile('raw.mov', 100 * MIB + 1)),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({
          title: 'Photos/raw.mov is larger than the 100 MiB upload limit.',
        }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Photos/raw.mov is larger than the 100 MiB upload limit.',
        description: 'Nothing was added. Remove this file or make it smaller, then drop again.',
      },
    ]);
    expect(host.writes).toEqual([]);
    expect(windowUploadRequests()).toEqual([]);

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('fr'));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: expect.stringMatching(/^Photos\/raw\.mov dépasse la limite d'envoi de 100\sMio\.$/u),
        description:
          'Rien n’a été ajouté. Retirez ce fichier ou réduisez sa taille, puis réessayez.',
      },
    ]);
  });

  test('a folder drop whose files fail shows one summary naming each failed file by its path in the drop', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      dirEntry('2024', [fileEntry(photoFile('a.png'))]),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '2 files failed to upload' }),
      ),
    );
    expect(host.writes).toHaveLength(2);
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: '2 files failed to upload',
        description:
          'Photos/cover.png: The file could not be saved. Try again.' +
          'Photos/2024/a.png: The file could not be saved. Try again.',
      },
    ]);
  });

  test('a folder drop whose same-named files fail in two subfolders names both paths', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const clips = dirEntry('Clips', [
      dirEntry('raw', [fileEntry(sizedFile('a.mov', 1))]),
      dirEntry('edited', [fileEntry(sizedFile('a.mov', 1))]),
    ]);

    dropWithFolders(dropZone, [clips], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '2 files failed to upload' }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: '2 files failed to upload',
        description:
          'Clips/raw/a.mov: The file could not be saved. Try again.' +
          'Clips/edited/a.mov: The file could not be saved. Try again.',
      },
    ]);
  });

  test('a folder drop with more failed files than the summary lists names the first three and counts the rest', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry(
      'Photos',
      Array.from({ length: 6 }, (_, index) => fileEntry(photoFile(`${index}.png`))),
    );

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '6 files failed to upload' }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: '6 files failed to upload',
        description:
          'Photos/0.png: The file could not be saved. Try again.' +
          'Photos/1.png: The file could not be saved. Try again.' +
          'Photos/2.png: The file could not be saved. Try again.' +
          'and 3 more',
      },
    ]);
  });

  test('a folder drop summary of six failed files follows a language switch as a whole', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry(
      'Photos',
      Array.from({ length: 6 }, (_, index) => fileEntry(photoFile(`${index}.png`))),
    );

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '6 files failed to upload' }),
      ),
    );

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('fr'));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: "L'envoi de 6 fichiers a échoué",
        description: expect.stringMatching(
          /^Photos\/0\.png\s:\sLe fichier n'a pas pu être enregistré\. Réessayez\.Photos\/1\.png\s:\sLe fichier n'a pas pu être enregistré\. Réessayez\.Photos\/2\.png\s:\sLe fichier n'a pas pu être enregistré\. Réessayez\.et 3 de plus$/u,
        ),
      },
    ]);
  });

  test('a folder drop with one failed file more than the summary lists names all four', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    host.answer({ ok: false, reason: 'disk' });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry(
      'Photos',
      Array.from({ length: 4 }, (_, index) => fileEntry(photoFile(`${index}.png`))),
    );

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '4 files failed to upload' }),
      ),
    );
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: '4 files failed to upload',
        description:
          'Photos/0.png: The file could not be saved. Try again.' +
          'Photos/1.png: The file could not be saved. Try again.' +
          'Photos/2.png: The file could not be saved. Try again.' +
          'Photos/3.png: The file could not be saved. Try again.',
      },
    ]);
  });

  test('a folder drop whose files are refused because the workspace is out of storage shows the one storage notice instead of a failed-file summary', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
    endpoint.answerCloud('me.get', () => accountAnswerFor(principal));
    endpoint.answerCloud('brains.get', () => brainAnswerFor(BRAIN_ID, principal));
    onTestFinished(() => setBrowserBrainId(null));
    bindBrowserBrainPrincipal(principal);
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      dirEntry('2024', [fileEntry(photoFile('a.png'))]),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: 'This workspace is out of storage' }),
      ),
    );
    expect(shownNotices().map(({ title }) => title)).toEqual(['This workspace is out of storage']);
    expect(host.writes).toEqual([]);
    await waitFor(() =>
      expect(endpoint.requests.map(({ url }) => url.pathname)).toContain(`/v1/brains/${BRAIN_ID}`),
    );
  });

  test('a folder drop with a subfolder that cannot be listed adds the rest and names that folder, failing no file', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      dirEntry('locked', [fileEntry(photoFile('a.png'))], { readError: true }),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: "A folder couldn't be read on this device" }),
      ),
    );
    expect(shownNotices()).toHaveLength(2);
    expect(shownNotices()).toEqual(
      expect.arrayContaining([
        { type: 'success', title: 'Added one file', description: 'Brain root' },
        {
          type: 'error',
          title: "A folder couldn't be read on this device",
          description: 'Nothing in Photos/locked was added.',
        },
      ]),
    );
    expect(writtenDestinations(host.writes)).toEqual([
      { name: 'cover.png', folder: 'Photos', parentPath: 'Photos/cover.png' },
    ]);
  });

  test('a folder drop with an unreadable file and two unreadable folders adds the readable sibling and names each unreadable path as a code path with unsafe characters shown as escapes', async () => {
    const host = openDesktopCloudWindow({ bound: true });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(true);
    const photos = dirEntry('Photos', [
      fileEntry(photoFile('cover.png')),
      unreadableFileEntry('evil\u202Egnp.exe'),
      dirEntry('lock\u202Eed', [fileEntry(photoFile('a.png'))], { readError: true }),
      dirEntry('private', [fileEntry(photoFile('b.png'))], { readError: true }),
    ]);

    dropWithFolders(dropZone, [photos], []);

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({ title: '1 file failed to upload' }),
      ),
    );
    expect(writtenDestinations(host.writes)).toEqual([
      { name: 'cover.png', folder: 'Photos', parentPath: 'Photos/cover.png' },
    ]);
    expect(shownNotices()).toHaveLength(3);
    expect(shownNotices()).toEqual(
      expect.arrayContaining([
        { type: 'success', title: 'Added one file', description: 'Brain root' },
        {
          type: 'error',
          title: '1 file failed to upload',
          description: "Photos/evil\\u202egnp.exe couldn't be read on this device.",
        },
        {
          type: 'error',
          title: "2 folders couldn't be read on this device",
          description:
            'Nothing in Photos/lock\\u202eed was added.Nothing in Photos/private was added.',
        },
      ]),
    );
    const codePaths = Array.from(
      document.querySelectorAll('[data-slot="notice-description"] code'),
      (code) => ({
        text: code.textContent,
        dir: code.getAttribute('dir'),
        translate: code.getAttribute('translate'),
      }),
    );
    expect(codePaths).toEqual(
      expect.arrayContaining([
        { text: 'Photos/evil\\u202egnp.exe', dir: 'ltr', translate: 'no' },
        { text: 'Photos/lock\\u202eed', dir: 'ltr', translate: 'no' },
        { text: 'Photos/private', dir: 'ltr', translate: 'no' },
      ]),
    );

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('fr'));
    expect(shownNotices()).toEqual(
      expect.arrayContaining([
        {
          type: 'error',
          title: "L'envoi d'un fichier a échoué",
          description: 'Photos/evil\\u202egnp.exe n’a pas pu être lu sur cet appareil.',
        },
        {
          type: 'error',
          title: '2 dossiers n’ont pas pu être lus sur cet appareil',
          description:
            'Rien de Photos/lock\\u202eed n’a été ajouté.Rien de Photos/private n’a été ajouté.',
        },
      ]),
    );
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

  test('without a bound folder, a page whose Desktop reply comes back after another brain opens goes to neither brain, and the file Desktop staged is still credited to the first', async () => {
    const host = openDesktopCloudWindow({ bound: false });
    const cloud = issued(window.okDesktop?.cloud);
    const writeAsset = cloud.writeAsset;
    const reply = Promise.withResolvers<void>();
    releaseAtTeardown(() => reply.resolve());
    vi.spyOn(cloud, 'writeAsset').mockImplementation(async (file, target) => {
      const staged = await writeAsset(file, target);
      await reply.promise;
      return file.name.endsWith('.md') ? { ok: false, reason: 'not-bound' } : staged;
    });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(false);
    const page = new File(['# Plan\n'], 'plan.md', { type: 'text/markdown' });
    const photo = photoFile('cover.png');

    dropWithFolders(dropZone, [dirEntry('Notes', [fileEntry(page), fileEntry(photo)])], []);
    await waitFor(() =>
      expect(writtenDestinations(host.writes)).toEqual([
        { name: 'cover.png', folder: 'Notes', parentPath: 'Notes/cover.png' },
        { name: 'plan.md', folder: 'Notes', parentPath: 'Notes/plan.md' },
      ]),
    );

    const previous = getShownBrain();
    if (previous?.kind !== 'cloud') expect.unreachable('the drop started in a Cloud brain');
    const binderId = '0195ca00-0000-7000-8000-0000000000d2';
    switchBrainScope({ brainPath: null });
    enterBrain({
      brain: { ...previous.brain, brainId: issued(parseCloudBrainId(binderId)) },
      name: 'Binder',
    });
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    expect(getShownBrain()).toMatchObject({ kind: 'cloud', name: 'Binder' });
    const stopped = renderHook(() => useUploadsStoppedOnLeave());
    onTestFinished(() => dismissUploadsStoppedOnLeave());
    reply.resolve();

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Added one file to Knowledge',
        description: 'Brain root',
      }),
    );
    expect(requestsBeyondListing(binderId)).toEqual([]);
    expect(requestsBeyondListing(BRAIN_ID)).toEqual([]);
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Added one file to Knowledge', description: 'Brain root' },
    ]);
    expect(stopped.result.current).toBe(true);
  });

  test('without a bound folder, a file refused for storage while a page awaits Desktop shows no storage notice once another brain opens, and the stopped page says uploads stopped', async () => {
    openDesktopCloudWindow({ bound: false });
    const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
    endpoint.answerCloud('me.get', () => accountAnswerFor(principal));
    endpoint.answerCloud('brains.get', () => brainAnswerFor(BRAIN_ID, principal));
    onTestFinished(() => setBrowserBrainId(null));
    bindBrowserBrainPrincipal(principal);
    const cloud = issued(window.okDesktop?.cloud);
    const reply = Promise.withResolvers<void>();
    releaseAtTeardown(() => reply.resolve());
    vi.spyOn(cloud, 'writeAsset').mockImplementation(async () => {
      await reply.promise;
      return { ok: false, reason: 'not-bound' };
    });
    const dropZone = await renderEmptyTree();
    await folderStateReadAs(false);
    const page = new File(['# Plan\n'], 'plan.md', { type: 'text/markdown' });

    dropWithFolders(
      dropZone,
      [dirEntry('Notes', [fileEntry(page), fileEntry(photoFile('cover.png'))])],
      [],
    );
    await waitFor(() => expect(cloud.writeAsset).toHaveBeenCalledTimes(1));

    const previous = getShownBrain();
    if (previous?.kind !== 'cloud') expect.unreachable('the drop started in a Cloud brain');
    const binderId = '0195ca00-0000-7000-8000-0000000000d3';
    switchBrainScope({ brainPath: null });
    enterBrain({
      brain: { ...previous.brain, brainId: issued(parseCloudBrainId(binderId)) },
      name: 'Binder',
    });
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    const stopped = renderHook(() => useUploadsStoppedOnLeave());
    onTestFinished(() => dismissUploadsStoppedOnLeave());
    reply.resolve();

    await waitFor(() => expect(stopped.result.current).toBe(true));
    expect(shownNotices().map(({ title }) => title)).not.toContain(
      'This workspace is out of storage',
    );
    expect(requestsBeyondListing(binderId)).toEqual([]);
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

  test('a folder drop of 101 files onto a brain on this computer uploads every file and refuses nothing', async () => {
    const localEndpoint = createLocalEndpointStandIn();
    const atlas = lifecycleCloud({ folder: 'Notes' });
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
        ...localEndpoint.inputs,
        fetch: async (url, init) => {
          const target = new URL(url);
          if (target.origin !== ATLAS_SERVER) return localEndpoint.inputs.fetch(url, init);
          if (target.pathname.includes('/uploads')) return atlas.fetch(url, init);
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
    const dropZone = await renderEmptyTree();
    const names = Array.from({ length: 101 }, (_, index) => `note-${index}.md`);
    const notes = dirEntry(
      'Notes',
      names.map((name) => fileEntry(new File(['x'], name))),
    );

    dropWithFolders(dropZone, [notes], []);

    await waitFor(() => expect(shownNotices()).toHaveLength(1), { timeout: 10_000 });
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Uploaded 101 files', description: 'Brain root' },
    ]);
    expect(
      atlas.createBodies
        .map(({ target }) =>
          target.kind === 'new' ? `${target.folder ?? ''}/${target.name}` : target.kind,
        )
        .sort(),
    ).toEqual(names.map((name) => `Notes/${name}`).sort());
  });

  test('a folder dropped onto a folder whose rename is still in flight, in a brain the brain list has not named yet, adds nothing and says so', async () => {
    const localEndpoint = createLocalEndpointStandIn();
    const atlas = lifecycleCloud({ folder: 'notes' });
    const renameArrived = Promise.withResolvers<void>();
    const renameAnswer = Promise.withResolvers<void>();
    releaseAtTeardown(() => renameAnswer.resolve());
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
        ...localEndpoint.inputs,
        fetch: async (url, init) => {
          const target = new URL(url);
          if (target.origin !== ATLAS_SERVER) return localEndpoint.inputs.fetch(url, init);
          if (target.pathname.includes('/uploads')) return atlas.fetch(url, init);
          const action = parseFileActionRequest(url, init);
          if (action?.action === 'move') {
            renameArrived.resolve();
            await renameAnswer.promise;
            return fileMovedAnswer(action, String(action.body.path), { moved: [] });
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
    switchBrainScope({ brainPath: localBrainPath(ATLAS) });
    enterBrain({ brain: { host: 'device', brainId: ATLAS }, server: ATLAS_SERVER });
    expect(getShownBrain()).toMatchObject({ kind: 'local' });
    expect(brainNameOf(getShownBrain())).toBe(null);
    const row = await renderPopulatedTree();
    emitFileTreeMenuActionRename(
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      'archive',
    );
    await renameArrived.promise;

    dropWithFolders(row, [dirEntry('Trip', [fileEntry(photoFile('plan.png'))])], []);

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'That folder is busy',
        description:
          'Nothing was added. Drop again once the current change to this folder finishes.',
      },
    ]);
    renameAnswer.resolve();
    expect(atlas.createBodies).toEqual([]);
  });

  test('showing another brain mid-drop stops the drop in the brain it was dropped on and sends the other brain nothing', async () => {
    const localEndpoint = createLocalEndpointStandIn();
    const atlas = lifecycleCloud({ folder: 'notes' });
    const partsHeld = Promise.withResolvers<void>();
    releaseAtTeardown(() => partsHeld.resolve());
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
