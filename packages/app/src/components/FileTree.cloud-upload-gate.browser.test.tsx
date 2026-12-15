import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import {
  UploadCreateRequestSchema,
  type UploadLifecycleProblemType,
  uploadProblemAnswer,
  uploadProblemStatus,
} from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import {
  createElement,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { brainScopeFromPath, initializeBrainScope } from '@/lib/brain-scope';
import type { Notice } from '@/lib/toast';
import { uploadedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const BROWSER_UPLOADS = `${CLOUD_BRAIN_PATHNAME}/v1/brains/${CLOUD_BRAIN_ID}/uploads`;
const LOCAL_PATHNAME = '/';
const POPULATED_ROW_PATH = 'notes/source.mdx';
const EXTERNAL_FILE_DROP_TARGET_ATTR = 'data-ok-external-file-drop-target';
const POPULATED_DOCUMENTS = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-05-18T00:00:00.000Z' },
  {
    kind: 'document',
    docName: 'notes/source.mdx',
    docExt: '.mdx',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
];
const RESERVED_FOLDER_DOCUMENTS = [
  { kind: 'folder', path: '__file__', size: 0, modified: '2026-05-18T00:00:00.000Z' },
];
let listedDocuments: unknown[] = [];
let shadowRow: { readonly path: string; readonly type: 'file' | 'folder' } = {
  path: POPULATED_ROW_PATH,
  type: 'file',
};

const fetchUrls: string[] = [];
const uploadedFileNames: string[] = [];

interface CreateBody {
  readonly target: { readonly kind: 'new'; readonly name: string; readonly folder?: string };
}

interface LifecycleRequest {
  readonly method: string;
  readonly url: string;
  readonly sha256?: string;
  readonly body?: CreateBody;
}

const PHOTO_SHA256 = '4ffd8bb30991e3a6f28d1d03f1aedcd02ccf8e0cc16bb9e969e7bc2bda1ddf03';
const EXPIRES_AT = '2026-10-01T01:00:00.000Z';
const LIMIT_BYTES = 20 * 1024 * 1024;

const lifecycleRequests: LifecycleRequest[] = [];
const uploadedParts = new Map<string, Uint8Array>();
const createBodies = new Map<string, CreateBody>();
let createResponse: (request: CreateBody, uploadId: string) => Response;
let partResponse: (() => Response) | undefined;
let listingGate: Promise<void> | null = null;
const ALREADY_HERE = 'Already in this folder';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function v1RefusalResponse(
  type: UploadLifecycleProblemType,
  fields: Record<string, unknown> = {},
  message = 'Refused',
): Response {
  const { code, data } = uploadProblemAnswer({ type, ...fields });
  return jsonResponse(
    { defined: true, code, message, ...(data === undefined ? {} : { data }) },
    uploadProblemStatus(type),
  );
}

function uploadedPath({ target }: CreateBody): string {
  return target.folder ? `${target.folder}/${target.name}` : target.name;
}

function dedupedCreate(request: CreateBody): Response {
  return jsonResponse(
    {
      kind: 'existing_asset',
      asset: uploadedAssetItem(uploadedPath(request), {
        id: 'ast_00000000000000000000000001',
        etag: '"asset-existing"',
      }),
      uploadId: null,
      requestId: null,
      pageUrl: null,
    },
    201,
  );
}

const sentUploadId = (uploadId: string) =>
  resourceIdFromUuid('upload', `00000000-0000-4000-8000-${uploadId.slice(1).padStart(12, '0')}`);

function localUploadIds(url: string): string {
  return url.replace(
    /upl_[0-9a-z]{26}/g,
    (sent) => [...createBodies.keys()].find((uploadId) => sentUploadId(uploadId) === sent) ?? sent,
  );
}

function uploadOf(request: CreateBody, uploadId: string) {
  return {
    id: sentUploadId(uploadId),
    brainId: CLOUD_BRAIN_ID,
    reason: null,
    path: uploadedPath(request),
    name: request.target.name,
    size: LIMIT_BYTES,
    mode: 'single',
    partSize: LIMIT_BYTES,
    partCount: 1,
    partsReceived: [],
    expiresAt: EXPIRES_AT,
    requestId: null,
    createdBy: { userId: 'usr-test', name: '', image: null, email: '' },
    createdAt: EXPIRES_AT,
  };
}

function createdUpload(request: CreateBody, uploadId: string): Response {
  return jsonResponse(
    {
      kind: 'upload',
      ...uploadOf(request, uploadId),
      status: 'uploading',
      result: null,
      maxConcurrentParts: 1,
      pageUrl: null,
    },
    201,
  );
}

async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const PART_PATH = /\/v1\/brains\/[^/]+\/uploads\/([^/]+)\/parts\/(\d+)$/;
const CONTROL_PATH = /\/v1\/brains\/[^/]+\/uploads(?:\/([^/]+)\/(complete|end))?$/;

function controlPath(url: string): RegExpExecArray | null {
  return CONTROL_PATH.exec(new URL(url, 'https://browser.test').pathname);
}

function partPath(url: string): RegExpExecArray | null {
  return PART_PATH.exec(new URL(url, 'https://browser.test').pathname);
}

async function answerLifecycle(sent: string, init: RequestInit | undefined): Promise<Response> {
  const url = localUploadIds(sent);
  const method = init?.method ?? 'GET';
  const control = controlPath(url);
  if (method === 'POST' && control !== null && control[1] === undefined) {
    const { idempotencyKey: _key, ...sent } = JSON.parse(String(init?.body)) as Record<
      string,
      unknown
    >;
    const body = UploadCreateRequestSchema.parse(sent);
    if (body.target.kind !== 'new') return new Response(null, { status: 501 });
    lifecycleRequests.push({ method, url, body });
    uploadedFileNames.push(body.target.name);
    const uploadId = `u${createBodies.size + 1}`;
    createBodies.set(uploadId, body);
    return createResponse(body, uploadId);
  }
  const part = partPath(url);
  if (method === 'PUT' && part) {
    const bytes = init?.body as Uint8Array;
    const sha256 = new Headers(init?.headers).get('openknowledge-sha256') ?? undefined;
    lifecycleRequests.push({ method, url, sha256 });
    if (partResponse !== undefined) return partResponse();
    uploadedParts.set(part[1] ?? '', bytes);
    return jsonResponse({ partNumber: Number(part[2]), size: bytes.byteLength });
  }
  if (method === 'POST' && control?.[2] === 'complete') {
    lifecycleRequests.push({ method, url });
    const uploadId = control[1] ?? '';
    const local = localUploadIds(uploadId);
    const upload = uploadOf(
      createBodies.get(local) ?? { target: { kind: 'new', name: 'missing' } },
      local,
    );
    return jsonResponse({
      ...upload,
      status: 'complete',
      result: {
        kind: 'asset',
        asset: uploadedAssetItem(upload.path, {
          id: resourceIdFromUuid(
            'asset',
            `00000000-0000-4000-8000-${local.slice(1).padStart(12, '0')}`,
          ),
          etag: `"${local}"`,
        }),
        digest: {
          kind: 'sha256',
          value: await sha256Of(uploadedParts.get(uploadId) ?? new Uint8Array()),
        },
        storedEtag: `"${local}"`,
        deduped: false,
        storedAssetReason: null,
      },
    });
  }
  lifecycleRequests.push({ method, url });
  return jsonResponse({ uploadId: control?.[1], status: 'incomplete' });
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchUrls.push(url);
    if (partPath(url) !== null || controlPath(url) !== null) return answerLifecycle(url, init);
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest) {
      const listing = () =>
        namespaceListingResponse(namespaceRequest, listingOf(listedDocuments).entries);
      return listingGate === null ? listing() : listingGate.then(listing);
    }
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/ok',
      });
    }
    return jsonResponse({ ok: true });
  });
}

function externalFileDataTransfer(files: readonly File[]): DataTransfer {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function recordDropEffect(dataTransfer: DataTransfer): () => DataTransfer['dropEffect'] {
  let effect = dataTransfer.dropEffect;
  Object.defineProperty(dataTransfer, 'dropEffect', {
    configurable: true,
    get: () => effect,
    set: (value: DataTransfer['dropEffect']) => {
      effect = value;
    },
  });
  return () => effect;
}

function dispatchDrag(
  target: HTMLElement,
  type: 'dragover' | 'drop',
  dataTransfer: DataTransfer,
): DragEvent {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    dataTransfer,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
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
  move() {}
  remove() {}
}

const model = new StubModel();
const uploadSuccess = vi.fn<(notice: Notice) => void>();

const errorNotices = vi.fn<(notice: Notice) => void>();
const infoNotices = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        const copy = {
          ...notice,
          title: renderedMessageText(notice.title),
          ...(notice.description === undefined
            ? {}
            : { description: renderedMessageText(notice.description) }),
        };
        if (notice.tone === 'success') uploadSuccess(copy);
        if (notice.tone === 'error') errorNotices(copy);
        if (notice.tone === 'info') infoNotices(copy);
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
      activeDocName: null,
      activeTarget: null,
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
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
function PierreTreeShadowRow() {
  const hostRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    if (shadow.childElementCount > 0) return;
    const row = document.createElement('div');
    row.dataset.itemPath = shadowRow.path;
    row.dataset.itemType = shadowRow.type;
    shadow.append(row);
  }, []);
  return createElement('ok-file-tree', { ref: hostRef });
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      header,
      onClickCapture,
    }: {
      header?: ReactNode;
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
    }) => (
      <div data-testid="fake-pierre-tree" role="tree" onClickCapture={onClickCapture}>
        {header}
        <PierreTreeShadowRow />
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');

const {
  __resetCloudUploadQueueForTests,
  cloudUploadClient,
  cloudUploadQueue,
  createCloudUploadQueue,
} = await import('@/editor/image-upload/cloud-upload-queue');
const { resetArrivingAssetLinks } = await import('@/lib/arriving-asset-links');
const { UPLOAD_REFUSAL_CASES, expectRefusalShown, refusalResponse } = await import(
  '@/editor/image-upload/upload-refusal-cases.test-helper'
);

function waitingUploads(): string[] {
  return [...cloudUploadQueue().jobs().values()]
    .filter((job) => job.phase.kind === 'waiting')
    .map((job) => job.name)
    .sort();
}
const { assetBytes, installOfflineCloudUploadQueue } = await import(
  '@/editor/image-upload/cloud-lifecycle.test-helper'
);

function photoFile(name: string): File {
  return new File([assetBytes('png')], name, { type: 'image/png' });
}
const { brainCapabilities, setBrowserBrainId, setBrowserBrainEntryAccess } = await import(
  '@/lib/brain-capabilities'
);
const {
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
  __resetFileOpsCapabilityStoreForTests,
} = await import('@/lib/file-ops-capability-store');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { setAdvertisedServerCapabilities, __resetServerCapabilitiesStoreForTests } = await import(
  '@/lib/server-capabilities-store'
);

function openAt(pathname: string): void {
  window.history.replaceState(null, '', pathname);
  initializeBrainScope(brainScopeFromPath(pathname));
  setBrowserBrainId(pathname === CLOUD_BRAIN_PATHNAME ? CLOUD_BRAIN_ID : null);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

function offerUpload(upload: boolean): void {
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload }, true);
}

function lifecycleCalls(): string[] {
  return lifecycleRequests.map((request) => `${request.method} ${request.url}`);
}

function resetUploadState(): void {
  fetchUrls.length = 0;
  uploadedFileNames.length = 0;
  lifecycleRequests.length = 0;
  uploadedParts.clear();
  createBodies.clear();
  createResponse = createdUpload;
  partResponse = undefined;
  listingGate = null;
  __resetCloudUploadQueueForTests();
  resetArrivingAssetLinks();
  uploadSuccess.mockReset();
  errorNotices.mockClear();
  infoNotices.mockClear();
}

async function renderEmptyTreeAt(pathname: string) {
  openAt(pathname);
  renderWithI18n(<FileTree />);
  return await screen.findByRole('region', { name: 'File drop zone' });
}

function dropExternalFile(dropZone: HTMLElement, file: File) {
  return dispatchDrag(dropZone, 'drop', externalFileDataTransfer([file]));
}

function dropExternalFiles(dropZone: HTMLElement, files: readonly File[]) {
  dispatchDrag(dropZone, 'drop', externalFileDataTransfer(files));
}

function expectNoFailureReported(): void {
  expect(screen.queryByRole('alert')).toBeNull();
  expect(errorNotices).not.toHaveBeenCalled();
}

describe('FileTree empty-tree external file drop is gated on the upload capability', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetUploadState();
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    openAt(LOCAL_PATHNAME);
    consoleWarnSpy.mockRestore();
  });

  test('a server that does not offer upload refuses the drop on either host', async ({
    onTestFailed,
    signal,
  }) => {
    for (const pathname of [CLOUD_BRAIN_PATHNAME, LOCAL_PATHNAME]) {
      resetUploadState();
      offerUpload(false);
      const dropZone = await renderEmptyTreeAt(pathname);

      const drop = dropExternalFile(
        dropZone,
        new File(['hello'], 'notes.txt', { type: 'text/plain' }),
      );
      expect(drop.defaultPrevented, pathname).toBe(true);
      expect(screen.getByText('No files yet.')).toBeVisible();

      expect(fetchUrls.length).toBeGreaterThan(0);
      expect(uploadedFileNames).toEqual([]);

      act(() => setFileOpsCapabilities(DISK_FILE_OPS_CAPABILITIES, true));
      const reported = Promise.withResolvers<void>();
      const reportSuccess = vi
        .fn(() => reported.resolve())
        .mockName(`allowed.png upload success on ${pathname}`);
      uploadSuccess.mockImplementationOnce(reportSuccess);
      onTestFailed(() => expect(reportSuccess).toHaveBeenCalled());
      dropExternalFile(
        screen.getByRole('region', { name: 'File drop zone' }),
        photoFile('allowed.png'),
      );
      await reported.promise;
      signal.throwIfAborted();
      expect(uploadSuccess).toHaveBeenCalled();
      expect(uploadedFileNames, pathname).toEqual(['allowed.png']);
      cleanup();
    }
  });

  test('a cloud brain that offers upload runs the drop through the upload lifecycle', async () => {
    offerUpload(true);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);
    expect(brainCapabilities().cloudAssetUploads).toBe(true);

    dropExternalFile(dropZone, photoFile('photo.png'));

    await waitFor(() =>
      expect(uploadSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Uploaded one file', description: 'Brain root' }),
      ),
    );
    expect(lifecycleRequests).toEqual([
      {
        method: 'POST',
        url: BROWSER_UPLOADS,
        body: {
          target: { kind: 'new', name: 'photo.png', folder: '' },
          size: 33,
          contentType: 'image/png',
          sha256: PHOTO_SHA256,
          channel: 'web',
        },
      },
      { method: 'PUT', url: `${BROWSER_UPLOADS}/u1/parts/1`, sha256: PHOTO_SHA256 },
      { method: 'POST', url: `${BROWSER_UPLOADS}/u1/complete` },
    ]);
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('a cloud drop enqueues every file at once and reports the batch', async ({
    onTestFinished,
  }) => {
    offerUpload(true);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);
    const firstPart = Promise.withResolvers<void>();
    const releaseParts = Promise.withResolvers<void>();
    const secondFile = photoFile('b.png');
    const readSecondFile = secondFile.arrayBuffer.bind(secondFile);
    const readSpy = vi.spyOn(secondFile, 'arrayBuffer').mockImplementation(async () => {
      await firstPart.promise;
      return readSecondFile();
    });
    const queue = cloudUploadQueue();
    const fetchMock = makeFetchMock();
    globalThis.fetch = async (input, init) => {
      const response = fetchMock(input, init);
      if (init?.method === 'PUT') {
        firstPart.resolve();
        await releaseParts.promise;
      }
      return response;
    };
    onTestFinished(() => {
      firstPart.resolve();
      releaseParts.resolve();
      readSpy.mockRestore();
    });

    try {
      dropExternalFiles(dropZone, [photoFile('a.png'), secondFile]);

      await waitFor(() => expect(createBodies.size).toBe(2));
      expect(lifecycleCalls().slice(0, 2)).toEqual([
        `POST ${BROWSER_UPLOADS}`,
        `PUT ${BROWSER_UPLOADS}/u1/parts/1`,
      ]);
      releaseParts.resolve();

      await waitFor(() =>
        expect(uploadSuccess).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'Uploaded 2 files', description: 'Brain root' }),
        ),
      );
      expect(lifecycleCalls().sort()).toEqual([
        `POST ${BROWSER_UPLOADS}`,
        `POST ${BROWSER_UPLOADS}`,
        `POST ${BROWSER_UPLOADS}/u1/complete`,
        `POST ${BROWSER_UPLOADS}/u2/complete`,
        `PUT ${BROWSER_UPLOADS}/u1/parts/1`,
        `PUT ${BROWSER_UPLOADS}/u2/parts/1`,
      ]);
      expect([...uploadedFileNames].sort()).toEqual(['a.png', 'b.png']);
    } finally {
      firstPart.resolve();
      releaseParts.resolve();
      readSpy.mockRestore();
      await waitFor(() => expect(queue.hasPending()).toBe(false));
    }
  });

  test('a refusal waits for the batch and shows its limit and next step in the active language', async ({
    onTestFinished,
  }) => {
    offerUpload(true);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);
    const { BaseToaster } = await import('./ui/base-toast');
    renderWithI18n(<BaseToaster />);
    const sibling = Promise.withResolvers<void>();
    const refused = 'clip.png';
    const queue = cloudUploadQueue();
    let sawFailure = false;
    const stop = queue.subscribe(() => {
      if (
        [...queue.jobs().values()].some(
          (job) => job.name === refused && job.phase.kind === 'failed',
        )
      )
        sawFailure = true;
    });
    onTestFinished(stop);
    onTestFinished(() => dynamicActivate('en'));
    createResponse = (request, id) =>
      request.target.name === refused
        ? refusalResponse({
            name: 'too large',
            fileName: refused,
            answersAt: 'create',
            status: 400,
            problem: {
              type: 'urn:openknowledge:error:file-too-large',
              title: 'Too large',
              limitBytes: 1572864,
            },
            nextStep: 'use-smaller-file',
          })
        : createdUpload(request, id);
    const fetch = makeFetchMock();
    globalThis.fetch = async (input, init) => {
      if (init?.method === 'PUT') await sibling.promise;
      return fetch(input, init);
    };
    try {
      dropExternalFiles(dropZone, [photoFile(refused), photoFile('small.png')]);
      await waitFor(() => {
        expect(sawFailure).toBe(true);
        expect([...queue.jobs().values()].map((job) => job.name)).toEqual(['small.png']);
      });
      expect(errorNotices).not.toHaveBeenCalled();
      await act(() => dynamicActivate('fr'));
    } finally {
      sibling.resolve();
    }
    const title = "clip.png dépasse la limite d'envoi de 1,5 Mio.";
    const detail =
      'Choisissez un fichier plus petit, ou réduisez celui-ci et ajoutez-le à nouveau.';
    await waitFor(() => expect(errorNotices).toHaveBeenCalledOnce());
    expect(errorNotices.mock.calls[0]?.[0]).toMatchObject({ title, description: detail });
    const notice = screen.getByRole('dialog', { name: title });
    expect(notice).toHaveAccessibleDescription(detail);
    await act(() => dynamicActivate('en'));
    expect(notice).toHaveAccessibleName('clip.png is larger than the 1.5 MiB upload limit.');
    expect(notice).toHaveAccessibleDescription(
      'Choose a smaller file, or make this one smaller and add it again.',
    );
  });

  test('a cloud refusal reports the translated reason under the file name', async () => {
    offerUpload(true);
    createResponse = () => v1RefusalResponse('urn:openknowledge:error:unsupported-asset-type');
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

    const { BaseToaster } = await import('./ui/base-toast');
    renderWithI18n(<BaseToaster />);
    dropExternalFile(dropZone, photoFile('photo.png'));

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "This file type can't be uploaded. Try a different file.",
          description: 'photo.png',
        }),
      ),
    );
    const card = await screen.findByRole('dialog', {
      name: "This file type can't be uploaded. Try a different file.",
    });
    expect(card).toHaveAccessibleDescription('photo.png');
    expect(card.querySelector('bdi')?.textContent).toBe('photo.png');
    expect(lifecycleCalls()).toEqual([`POST ${BROWSER_UPLOADS}`]);
    expect(uploadSuccess).not.toHaveBeenCalled();
  });

  test.each(UPLOAD_REFUSAL_CASES.map((refusal) => [refusal.name, refusal] as const))(
    'a cloud drop refused for %s names the file, the limit only when one applies and a next step',
    async (_name, refusal) => {
      offerUpload(true);
      __resetCloudUploadQueueForTests(
        createCloudUploadQueue({ client: cloudUploadClient, sleep: async () => undefined }),
      );
      if (refusal.answersAt === 'create') createResponse = () => refusalResponse(refusal);
      else partResponse = () => refusalResponse(refusal);
      const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

      dropExternalFile(dropZone, photoFile(refusal.fileName));

      await waitFor(() => expect(errorNotices).toHaveBeenCalledTimes(1));
      const notice = errorNotices.mock.calls[0]?.[0];
      expectRefusalShown(refusal, {
        title: String(notice?.title),
        description: typeof notice?.description === 'string' ? notice.description : undefined,
      });
      expect(lifecycleCalls()[0]).toBe(`POST ${BROWSER_UPLOADS}`);
      expect(uploadSuccess).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      drop: 'a refused cloud drop',
      pathname: CLOUD_BRAIN_PATHNAME,
      answer: () => {
        createResponse = () => v1RefusalResponse('urn:openknowledge:error:unsupported-asset-type');
      },
      shownBy: () => errorNotices,
    },
    {
      drop: 'a cloud drop already in the folder',
      pathname: CLOUD_BRAIN_PATHNAME,
      answer: () => {
        createResponse = dedupedCreate;
      },
      shownBy: () => infoNotices,
    },
  ])('$drop names a file with a bidi override escaped', async ({ pathname, answer, shownBy }) => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    offerUpload(true);
    answer();
    const dropZone = await renderEmptyTreeAt(pathname);

    dropExternalFile(dropZone, photoFile(`pho${rlo}gnp.png`));

    await waitFor(() => expect(shownBy()).toHaveBeenCalledTimes(1));
    const notice = shownBy().mock.calls[0]?.[0];
    const text = `${String(notice?.title)} ${String(notice?.description)}`;
    expect(text).toContain(`pho${shown}gnp.png`);
    expect(text).not.toContain(rlo);
  });

  test('a cloud drop of the same bytes under an existing name says it is already there and fails nothing', async () => {
    offerUpload(true);
    createResponse = dedupedCreate;
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

    dropExternalFile(dropZone, photoFile('photo.png'));

    await waitFor(() =>
      expect(infoNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: ALREADY_HERE, description: 'photo.png' }),
      ),
    );
    expect(infoNotices).toHaveBeenCalledTimes(1);
    expect(lifecycleCalls()).toEqual([`POST ${BROWSER_UPLOADS}`]);
    expect(uploadSuccess).not.toHaveBeenCalled();
    expectNoFailureReported();
  });

  test('a cloud drop of an existing file beside a new one reports one upload and no failure', async () => {
    offerUpload(true);
    createResponse = (request, uploadId) =>
      request.target.name === 'photo.png'
        ? dedupedCreate(request)
        : createdUpload(request, uploadId);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

    dropExternalFiles(dropZone, [photoFile('photo.png'), photoFile('new.png')]);

    await waitFor(() =>
      expect(uploadSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Uploaded one file', description: 'Brain root' }),
      ),
    );
    expect(infoNotices).toHaveBeenCalledWith(
      expect.objectContaining({ title: ALREADY_HERE, description: 'photo.png' }),
    );
    expectNoFailureReported();
  });

  test('a server that does not offer upload withholds the drag-over affordance', async () => {
    offerUpload(false);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);
    const dataTransfer = externalFileDataTransfer([
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ]);
    const dropEffect = recordDropEffect(dataTransfer);

    dispatchDrag(dropZone, 'dragover', dataTransfer);

    expect(dropZone.className).not.toContain('ring-2');
    expect(dropEffect()).toBe('none');
  });

  test('a cloud brain that offers upload lights the drag-over affordance', async () => {
    offerUpload(true);
    const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);
    const dataTransfer = externalFileDataTransfer([
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ]);
    const dropEffect = recordDropEffect(dataTransfer);

    dispatchDrag(dropZone, 'dragover', dataTransfer);

    await waitFor(() => expect(dropZone.className).toContain('ring-2'));
    expect(dropEffect()).toBe('copy');
  });
});

async function renderPopulatedTreeAt(
  pathname: string,
  documents: unknown[] = POPULATED_DOCUMENTS,
): Promise<HTMLElement> {
  listedDocuments = documents;
  openAt(pathname);
  renderWithI18n(<FileTree />);
  await screen.findByTestId('fake-pierre-tree');
  let row!: HTMLElement;
  await waitFor(() => {
    const found = document
      .querySelector('ok-file-tree')
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${shadowRow.path}"]`);
    if (!found) throw new Error('tree shadow row not rendered');
    row = found;
  });
  return row;
}

function dispatchAtRow(row: HTMLElement, type: 'dragover' | 'drop', dataTransfer: DataTransfer) {
  dispatchDrag(row, type, dataTransfer);
}

describe('FileTree populated-tree external file drop is gated on the upload capability', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetUploadState();
    listedDocuments = [];
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    listedDocuments = [];
    shadowRow = { path: POPULATED_ROW_PATH, type: 'file' };
    openAt(LOCAL_PATHNAME);
    consoleWarnSpy.mockRestore();
  });

  test('a row drop into the reserved root __file__/ folder names the path, the folder and a next step in the toast and the sidebar', async () => {
    offerUpload(true);
    createResponse = () =>
      v1RefusalResponse(
        'urn:openknowledge:error:asset-name-refused',
        { nameReason: 'reserved_path' },
        '__file__/x.bin is inside __file__/, a root folder reserved for the app, so the file was not uploaded. Upload it to another folder.',
      );
    shadowRow = { path: '__file__/', type: 'folder' };
    const row = await renderPopulatedTreeAt(CLOUD_BRAIN_PATHNAME, RESERVED_FOLDER_DOCUMENTS);

    dispatchAtRow(
      row,
      'drop',
      externalFileDataTransfer([new File(['x'], 'x.bin', { type: 'application/octet-stream' })]),
    );

    await waitFor(() => expect(errorNotices).toHaveBeenCalledTimes(1));
    expect(lifecycleRequests[0]?.body?.target.folder).toBe('__file__');
    const notice = errorNotices.mock.calls[0]?.[0];
    expect(notice?.title).toBe(
      '__file__/x.bin is inside __file__/, a folder reserved for the app, so it was not uploaded.',
    );
    expect(notice?.description).toBe('Add it to a different folder.');
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toBe(
      '__file__/x.bin is inside __file__/, a folder reserved for the app, so it was not uploaded. Add it to a different folder.',
    );
  });

  test.each([
    {
      copy: 'a reason that names the file',
      answer: () => jsonResponse({ unexpected: true }, 404),
      toastDescription: undefined,
      alert:
        "The cloud runs an older version than this app, so photo.png wasn't uploaded. Try again once the cloud is updated.",
    },
    {
      copy: 'a reason that names no file',
      answer: () => v1RefusalResponse('urn:openknowledge:error:unsupported-asset-type'),
      toastDescription: 'photo.png',
      alert: "photo.png: This file type can't be uploaded. Try a different file.",
    },
  ])(
    'the sidebar alert for a sole failed drop with $copy names the file once',
    async ({ answer, toastDescription, alert }) => {
      offerUpload(true);
      createResponse = answer;
      const dropZone = await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

      dropExternalFile(dropZone, photoFile('photo.png'));

      await waitFor(() => expect(errorNotices).toHaveBeenCalledTimes(1));
      expect(errorNotices.mock.calls[0]?.[0].description).toEqual(toastDescription);
      const banner = await screen.findByRole('alert');
      expect(banner.textContent).toBe(alert);
    },
  );

  test('a server that does not offer upload refuses the row drop on either host', async () => {
    for (const pathname of [CLOUD_BRAIN_PATHNAME, LOCAL_PATHNAME]) {
      offerUpload(false);
      const row = await renderPopulatedTreeAt(pathname);

      dispatchAtRow(
        row,
        'drop',
        externalFileDataTransfer([new File(['hello'], 'notes.txt', { type: 'text/plain' })]),
      );

      await waitFor(() => expect(fetchUrls.length).toBeGreaterThan(0));
      expect(uploadedFileNames).toEqual([]);
      cleanup();
    }
  });

  test('a cloud brain that offers upload creates the row drop in its drop-target folder', async () => {
    offerUpload(true);
    const row = await renderPopulatedTreeAt(CLOUD_BRAIN_PATHNAME);
    expect(brainCapabilities().cloudAssetUploads).toBe(true);

    dispatchAtRow(row, 'drop', externalFileDataTransfer([photoFile('photo.png')]));

    await waitFor(() =>
      expect(uploadSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Uploaded one file', description: 'notes' }),
      ),
    );
    expect(lifecycleRequests).toEqual([
      {
        method: 'POST',
        url: BROWSER_UPLOADS,
        body: {
          target: {
            kind: 'new',
            name: 'photo.png',
            folder: 'notes',
          },
          size: 33,
          contentType: 'image/png',
          sha256: PHOTO_SHA256,
          channel: 'web',
        },
      },
      { method: 'PUT', url: `${BROWSER_UPLOADS}/u1/parts/1`, sha256: PHOTO_SHA256 },
      { method: 'POST', url: `${BROWSER_UPLOADS}/u1/complete` },
    ]);
  });

  test('a row drop that waits for the connection frees the sidebar for the next drop, and both upload once the tab is back online', async () => {
    offerUpload(true);
    const offline = installOfflineCloudUploadQueue();
    const row = await renderPopulatedTreeAt(CLOUD_BRAIN_PATHNAME);

    dispatchAtRow(row, 'drop', externalFileDataTransfer([photoFile('first.png')]));
    await waitFor(() => expect(offline.onlineListeners()).toBe(1));
    dispatchAtRow(row, 'drop', externalFileDataTransfer([photoFile('second.png')]));
    await waitFor(() => expect(waitingUploads()).toEqual(['first.png', 'second.png']));
    expect(lifecycleCalls()).toEqual([]);

    act(() => offline.goOnline());

    await waitFor(() => expect([...uploadedFileNames].sort()).toEqual(['first.png', 'second.png']));
    await waitFor(() =>
      expect(
        uploadSuccess.mock.calls.map(([{ title, description }]) => ({ title, description })),
      ).toEqual([
        { title: 'Uploaded one file', description: 'notes' },
        { title: 'Uploaded one file', description: 'notes' },
      ]),
    );
    expectNoFailureReported();
  });

  test('a server that does not offer upload withholds the row drag-over affordance', async () => {
    offerUpload(false);
    const row = await renderPopulatedTreeAt(CLOUD_BRAIN_PATHNAME);
    const dataTransfer = externalFileDataTransfer([
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ]);
    const dropEffect = recordDropEffect(dataTransfer);

    dispatchAtRow(row, 'dragover', dataTransfer);

    expect(row.hasAttribute(EXTERNAL_FILE_DROP_TARGET_ATTR)).toBe(false);
    expect(dropEffect()).toBe('none');
  });

  test('a cloud brain that offers upload lights the row drag-over affordance', async () => {
    offerUpload(true);
    const row = await renderPopulatedTreeAt(CLOUD_BRAIN_PATHNAME);
    const dataTransfer = externalFileDataTransfer([
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ]);
    const dropEffect = recordDropEffect(dataTransfer);

    dispatchAtRow(row, 'dragover', dataTransfer);

    await waitFor(() => expect(row.hasAttribute(EXTERNAL_FILE_DROP_TARGET_ATTR)).toBe(true));
    expect(dropEffect()).toBe('copy');
  });
});

describe('FileTree asks for the brain folder only from a server with local files', () => {
  beforeEach(() => {
    resetUploadState();
    model.items.clear();
    model.listeners.clear();
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    offerUpload(false);
  });

  afterEach(() => {
    cleanup();
    openAt(LOCAL_PATHNAME);
    setBrainRuntime(false);
    __resetServerCapabilitiesStoreForTests();
  });

  test('a brain without local files never asks for the local brain, which it does not serve', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    await renderEmptyTreeAt(CLOUD_BRAIN_PATHNAME);

    await waitFor(() => expect(fetchUrls.length).toBeGreaterThan(0));
    expect(fetchUrls.filter((url) => /\/v1\/brains\/[^/]+$/.test(url))).toEqual([]);
  });

  test('a server is asked for the local brain once it reports local files', async () => {
    await renderEmptyTreeAt(LOCAL_PATHNAME);
    expect(fetchUrls.filter((url) => /\/v1\/brains\/[^/]+$/.test(url))).toEqual([]);
    act(() =>
      setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } }),
    );

    await waitFor(() => expect(fetchUrls).toContain(`${window.location.origin}/v1/brains/local`));
  });
});

expectPageListDoublesToConform('usePageList');
