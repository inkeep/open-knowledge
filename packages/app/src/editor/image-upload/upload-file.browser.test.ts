import { MarkdownManager } from '@inkeep/openknowledge-core';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  CLOUD_UPLOAD_LIMITS,
  type UploadLifecycleProblemType,
} from '@inkeep/openknowledge-core/uploads';
import { type Attributes, type Tracer, trace } from '@opentelemetry/api';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_URL,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
} from '@/lib/documents-fetch';
import { __resetUploadLimitsForTests, setUploadLimits } from '@/lib/upload-limits-store';
import { setEditorDocument, setEditorPath } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  TEST_UPLOADS,
  uploadRefusal,
} from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { unreadableFile } from './unreadable-file.test-helper.ts';
import { UploadFailedError } from './upload-failure.ts';
import { uploadFile } from './upload-file.ts';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const realFetch = globalThis.fetch;
const originalUrl = window.location.href;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const neverFetch = (() => {
  throw new Error('uploadFile reached the network for a file it could never hash');
}) as unknown as typeof fetch;

beforeEach(() => {
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note`);
  installTestCloudUploadQueue();
  globalThis.fetch = neverFetch;
});

afterEach(() => {
  __resetCloudUploadQueueForTests();
  __resetUploadLimitsForTests();
  window.history.replaceState(null, '', originalUrl);
  globalThis.fetch = realFetch;
});

function coverFile(): File {
  return new File([assetBytes('png')], 'cover.png', { type: 'image/png' });
}

function coverOfSize(size: number): File {
  const file = coverFile();
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

function advertiseMaxSize(maxSize: number): void {
  setUploadLimits({ ...CLOUD_UPLOAD_LIMITS, maxSize });
}

async function failureOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error,
  );
}

test('a cloud cover runs create, one part and complete, and resolves to the reserved path', async () => {
  const cloud = lifecycleCloud({ folder: 'assets' });
  globalThis.fetch = cloud.fetch;
  const result = await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });
  expect(result).toEqual({ url: '/assets/cover.png' });
  expect(cloud.routes).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `POST ${TEST_UPLOADS}/u1/complete`,
  ]);
  expect(cloud.createBodies[0]).toMatchObject({
    target: { kind: 'new', name: 'cover.png', parentDocumentPath: 'docs/note.md' },
    size: 33,
    contentType: 'image/png',
  });
});

test('a JPEG named like a PNG uploads under its own name and resolves to that path', async () => {
  const cloud = lifecycleCloud({ folder: 'assets' });
  globalThis.fetch = cloud.fetch;
  const result = await uploadFile(
    new File([assetBytes('jpeg')], 'photo.png', { type: 'image/png' }),
    ['image/png'],
    { documentPath: 'docs/note.md' },
  );
  expect(result).toEqual({ url: '/assets/photo.png' });
  expect(cloud.createBodies[0]).toMatchObject({
    target: { kind: 'new', name: 'photo.png', parentDocumentPath: 'docs/note.md' },
    size: 11,
    contentType: 'image/jpeg',
  });
});

test('text bytes named like an image upload under that name as text', async () => {
  const cloud = lifecycleCloud({ folder: 'assets' });
  globalThis.fetch = cloud.fetch;
  const result = await uploadFile(
    new File(['just some notes'], 'notes.png', { type: 'image/png' }),
    ['image/png'],
    { documentPath: 'docs/note.md' },
  );

  expect(result).toEqual({ url: '/assets/notes.png' });
  expect(cloud.createBodies[0]).toMatchObject({
    target: { name: 'notes.png' },
    contentType: 'text/plain',
  });
  expect(cloud.routes).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `POST ${TEST_UPLOADS}/u1/complete`,
  ]);
});

test('a file whose bytes cannot be read rejects with the diagnosed upload failure, not the raw read error', async () => {
  const failure = await failureOf(
    uploadFile(unreadableFile('cover.png'), ['image/png'], { documentPath: 'docs/note.md' }),
  );

  expect(failure).toBeInstanceOf(UploadFailedError);
  expect(failure).toMatchObject({ kind: 'file-unreadable' });
  expect((failure as Error).message).toContain("Couldn't read cover.png");
});

function refusing(
  type: UploadLifecycleProblemType,
  extensions: Record<string, unknown> = {},
): () => Response {
  return () => uploadRefusal(type, extensions);
}

test.for([
  [
    'urn:openknowledge:error:file-too-large',
    'cover.png is too large to upload. Choose a smaller file, or make this one smaller and add it again.',
  ],
  [
    'urn:openknowledge:error:unsupported-asset-type',
    "This file type can't be uploaded. Try a different file.",
  ],
  ['urn:openknowledge:error:api-timeout', 'The upload took too long to finish. Try again.'],
  ['urn:openknowledge:error:storage-full', 'There is no storage space left for this upload.'],
  [
    'urn:openknowledge:error:storage-quota-exceeded',
    'cover.png would take the brain past its storage limit. Delete files the brain no longer needs, then add it again.',
  ],
  ['urn:openknowledge:error:storage-error', 'The file could not be saved. Try again.'],
  [
    'urn:openknowledge:error:invalid-request',
    'This upload could not be read. Try adding the file again.',
  ],
  [
    'urn:openknowledge:error:asset-name-refused',
    "The name cover.png can't be used in this folder. Rename the file and add it again.",
  ],
] as const)(
  'a %s refusal at create reaches the caller as the translated copy, not the raw server title',
  async ([type, translated]) => {
    globalThis.fetch = lifecycleCloud({ refuseCreate: refusing(type) }).fetch;
    const failure = await failureOf(
      uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
    );

    expect(failure).toBeInstanceOf(UploadFailedError);
    expect(failure).toMatchObject({ kind: 'refused' });
    expect((failure as Error).message).toBe(translated);
  },
);

test('a project storage quota refusal at create reaches the caller naming the project limit', async () => {
  globalThis.fetch = lifecycleCloud({
    refuseCreate: refusing('urn:openknowledge:error:storage-quota-exceeded', {
      limitBytes: 100_000_000_000,
      usedBytes: 99_990_000_000,
      requestedBytes: 20_000_000,
    }),
  }).fetch;
  const failure = await failureOf(
    uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
  );

  expect(failure).toBeInstanceOf(UploadFailedError);
  expect(failure).toMatchObject({ kind: 'refused' });
  expect((failure as Error).message).toBe(
    'cover.png would take the brain past its 100 GB storage limit. Delete files the brain no longer needs, then add it again.',
  );
});

test('a too-large refusal at create that names the server limit reaches the caller quoting that limit', async () => {
  globalThis.fetch = lifecycleCloud({
    refuseCreate: refusing('urn:openknowledge:error:file-too-large', {
      limitBytes: 50 * MIB,
    }),
  }).fetch;
  const failure = await failureOf(
    uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
  );

  expect(failure).toBeInstanceOf(UploadFailedError);
  expect(failure).toMatchObject({ kind: 'refused' });
  expect((failure as Error).message).toBe(
    'cover.png is larger than the 50 MiB upload limit. Choose a smaller file, or make this one smaller and add it again.',
  );
});

test('a refusal body the upload contract does not know still reaches the caller as a refused upload', async () => {
  globalThis.fetch = lifecycleCloud({
    refuseCreate: () =>
      Response.json(
        { defined: true, code: 'STORAGE_READONLY', message: 'RAW SERVER TITLE' },
        { status: 500 },
      ),
  }).fetch;
  const failure = await failureOf(
    uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
  );

  expect(failure).toBeInstanceOf(UploadFailedError);
  expect(failure).toMatchObject({ kind: 'refused' });
  expect((failure as Error).message).toBe('Upload failed');
});

describe('a Web tab that went offline', () => {
  function openPage(): Editor {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: sharedExtensions,
    });
    setEditorPath(editor, 'docs/note.md');
    registerEditor('docs/note.md', editor);
    return editor;
  }

  test('a cover waits for the connection without sending a create, then uploads once the tab is back online', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    const offline = installOfflineCloudUploadQueue(cloud.fetch);
    const page = openPage();
    const waits: boolean[] = [];
    try {
      const upload = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        onWaiting: (waiting) => waits.push(waiting),
      });
      await vi.waitFor(() => expect(waits).toEqual([true]));
      expect(cloud.routes).toEqual([]);

      offline.goOnline();

      await expect(upload).resolves.toEqual({ url: '/assets/cover.png' });
      expect(waits).toEqual([true, false]);
      expect(cloud.routes).toEqual([
        `POST ${TEST_UPLOADS}`,
        `PUT ${TEST_UPLOADS}/u1/parts/1`,
        `POST ${TEST_UPLOADS}/u1/complete`,
      ]);
    } finally {
      unregisterEditor('docs/note.md', page);
      page.destroy();
    }
  });

  test('a waiting cover is cancelled with a notice once its page closes, and nothing is sent when the tab is back online', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    const offline = installOfflineCloudUploadQueue(cloud.fetch);
    const page = openPage();
    const waits: boolean[] = [];
    const upload = uploadFile(coverFile(), ['image/png'], {
      documentPath: 'docs/note.md',
      onWaiting: (waiting) => waits.push(waiting),
    });
    await vi.waitFor(() => expect(waits).toEqual([true]));

    unregisterEditor('docs/note.md', page);
    page.destroy();

    const failure = await failureOf(upload);
    expect(failure).toBeInstanceOf(UploadFailedError);
    expect((failure as UploadFailedError).kind).toBe('left-page');
    expect((failure as UploadFailedError).message).toBe(
      'Upload of cover.png was cancelled because you left the page.',
    );
    offline.goOnline();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cloud.routes).toEqual([]);
  });

  test('a cover keeps uploading when its picker goes away, as long as its page stays open', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    installOfflineCloudUploadQueue(cloud.fetch).goOnline();
    const page = openPage();
    const picker = new AbortController();
    try {
      const upload = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: { signal: picker.signal, onMoved: () => undefined },
      });
      picker.abort();
      await expect(upload).resolves.toEqual({ url: '/assets/cover.png' });
    } finally {
      unregisterEditor('docs/note.md', page);
      page.destroy();
    }
  });
});

describe('a Desktop cloud window', () => {
  let host: DesktopCloudHost;
  let linkInserts: (Attributes | undefined)[];

  beforeEach(() => {
    linkInserts = [];
    vi.spyOn(trace, 'getTracer').mockImplementation(
      () =>
        ({
          startSpan: (name: string, options?: { attributes?: Attributes }) => {
            if (name === 'ok.cloud.asset_link.inserted') linkInserts.push(options?.attributes);
            return { end: () => undefined };
          },
        }) as unknown as Tracer,
    );
  });

  afterEach(() => {
    host.uninstall();
    vi.restoreAllMocks();
  });

  async function untilWaitingForCreated(): Promise<void> {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    await expect.poll(() => host.statusListenerCount()).toBe(1);
  }

  test('with a bound folder writes a cover through the Desktop write call and resolves to the reserved path once the daemon creates it', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/image.png', deduped: false });
    const file = coverFile();

    const pending = uploadFile(file, ['image/png'], { documentPath: 'docs/note.md' });
    await untilWaitingForCreated();
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/image.png',
      reservedPath: 'docs/pasted-20261005-120000.png',
      uploadId: 'u1',
      deduped: false,
    });

    expect(await pending).toEqual({ url: '/docs/pasted-20261005-120000.png' });
    expect(host.writes).toEqual([
      {
        file,
        target: {
          projectUrl: DESKTOP_CLOUD_BRAIN_URL,
          parentPath: 'docs/note.md',
          linksPage: true,
          linkedAssetPaths: [],
          uploadLimits: CLOUD_UPLOAD_LIMITS,
        },
      },
    ]);
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'reserved' }]);
  });

  test('a cover for an open page tells the Desktop write call which files that page already links', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/cover-1.png', deduped: true });
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: sharedExtensions,
      content: new MarkdownManager({ extensions: sharedExtensions }).parse('![](cover.png)\n'),
    });
    setEditorPath(editor, 'docs/note.md');
    registerEditor('docs/note.md', editor);
    try {
      await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });
    } finally {
      unregisterEditor('docs/note.md', editor);
      editor.destroy();
    }

    expect(host.writes.map((write) => write.target.linkedAssetPaths)).toEqual([['docs/cover.png']]);
  });

  test("a Desktop write names the files in the window's last good listing, digest only for a finished cloud copy, so main can keep a staged drop off their names", async () => {
    host = installDesktopCloudHost({ bound: false });
    host.answer({ ok: true, path: 'docs/cover-1.png', deduped: false });
    const digest = 'c'.repeat(64);
    let listingUp = true;
    listBrainEntries.mockImplementation(async () => {
      if (!listingUp) throw listingUnreachable();
      return listingOf([
        { kind: 'document', documentPath: 'docs/note.md' },
        { kind: 'asset', path: 'docs/cover.png', sha256: digest, assetExt: 'png' },
        { kind: 'asset', path: 'docs/arriving.png', state: 'uploading', assetExt: 'png' },
      ]);
    });
    await fetchDocumentListShared();
    listingUp = false;
    await expect(fetchDocumentListShared()).rejects.toThrow('Failed to fetch');
    try {
      await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });
    } finally {
      __resetDocumentListInflightForTests();
      listBrainEntries.mockReset();
    }

    expect(host.writes.map((write) => write.target.listedAssets)).toEqual([
      [{ path: 'docs/cover.png', sha256: digest }, { path: 'docs/arriving.png' }],
    ]);
  });

  test("a cover for an open page names that page's document id to the Desktop write call", async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/cover.png', deduped: true });
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: sharedExtensions,
    });
    const page = new Y.Doc();
    onTestFinished(() => page.destroy());
    page.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-cover-page');
    setEditorPath(editor, 'docs/note.md');
    setEditorDocument(editor, page);
    registerEditor('docs/note.md', editor);
    try {
      await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });
    } finally {
      unregisterEditor('docs/note.md', editor);
      editor.destroy();
    }

    expect(host.writes.map((write) => write.target)).toEqual([
      {
        projectUrl: DESKTOP_CLOUD_BRAIN_URL,
        parentPath: 'docs/note.md',
        linksPage: true,
        pageId: 'doc-cover-page',
        linkedAssetPaths: [],
        uploadLimits: CLOUD_UPLOAD_LIMITS,
      },
    ]);
  });

  describe('when the daemon has not created the upload within the wait budget', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test('resolves to the written path at the budget and does not settle before it', async () => {
      host = installDesktopCloudHost({ bound: true });
      host.answer({ ok: true, path: 'docs/cover.png', deduped: false });
      let settled = false;
      const pending = uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }).then(
        (result) => {
          settled = true;
          return result;
        },
      );
      await untilWaitingForCreated();

      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(await pending).toEqual({ url: '/docs/cover.png' });
      expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'local' }]);
    });

    test('a staged cover resolves to the written path as soon as the daemon says it waits for the connection, and its follower still hears the later create', async () => {
      host = installDesktopCloudHost({ bound: false });
      host.answer({ ok: true, path: 'docs/cover.png', deduped: false });
      const moves: [string, string][] = [];
      const lifetime = new AbortController();
      let settled = false;
      const pending = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: { signal: lifetime.signal, onMoved: (from, to) => moves.push([from, to]) },
      }).then((result) => {
        settled = true;
        return result;
      });
      await untilWaitingForCreated();

      host.emit({
        kind: 'status',
        relPath: 'docs/cover.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      });
      await vi.advanceTimersByTimeAsync(1);

      expect(settled).toBe(true);
      expect(await pending).toEqual({ url: '/docs/cover.png' });
      expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'local' }]);
      host.emit({
        kind: 'created',
        root: 'staging',
        relPath: 'docs/cover.png',
        reservedPath: 'docs/cover-1.png',
        uploadId: 'u1',
        deduped: false,
      });
      await vi.waitFor(() => expect(moves).toEqual([['/docs/cover.png', '/docs/cover-1.png']]));
      lifetime.abort();
    });

    test('a window that already knows it is offline resolves a staged cover to the written path at once', async () => {
      host = installDesktopCloudHost({ bound: false });
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      host.answer({ ok: true, path: 'docs/cover.png', deduped: false });
      let settled = false;
      const pending = uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }).then(
        (result) => {
          settled = true;
          return result;
        },
      );

      await vi.advanceTimersByTimeAsync(1);

      expect(settled).toBe(true);
      expect(await pending).toEqual({ url: '/docs/cover.png' });
    });

    test('reports each later move of the path to the follower until the file settles', async () => {
      host = installDesktopCloudHost({ bound: true });
      host.answer({ ok: true, path: 'docs/image.png', deduped: false });
      const moves: [string, string][] = [];
      const lifetime = new AbortController();
      const pending = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: { signal: lifetime.signal, onMoved: (from, to) => moves.push([from, to]) },
      });
      await untilWaitingForCreated();
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      expect(await pending).toEqual({ url: '/docs/image.png' });

      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/image.png',
        reservedPath: 'docs/pasted-20261005-120000.png',
        uploadId: 'u1',
        deduped: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(moves).toEqual([['/docs/image.png', '/docs/pasted-20261005-120000.png']]);

      host.emit({
        kind: 'settled',
        relPath: 'docs/image.png',
        finalPath: 'docs/pasted-20261005-120000-1.png',
      });
      await vi.advanceTimersByTimeAsync(0);
      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/image.png',
        reservedPath: 'docs/elsewhere.png',
        uploadId: 'u2',
        deduped: false,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(moves).toEqual([
        ['/docs/image.png', '/docs/pasted-20261005-120000.png'],
        ['/docs/pasted-20261005-120000.png', '/docs/pasted-20261005-120000-1.png'],
      ]);
    });

    test('a widget that follows its path owns the page link fix until the file settles or the widget goes away', async () => {
      host = installDesktopCloudHost({ bound: true });
      host.answer({ ok: true, path: 'docs/image.png', deduped: false });
      const settles = new AbortController();
      const unmounts = new AbortController();
      const follow = (signal: AbortSignal) => ({ signal, onMoved: () => {} });

      const first = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: follow(settles.signal),
      });
      await untilWaitingForCreated();
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      await first;
      host.answer({ ok: true, path: 'docs/other.png', deduped: false });
      const second = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: follow(unmounts.signal),
      });
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      await second;
      expect(host.leases).toEqual([
        'take docs/image.png docs/note.md',
        'take docs/other.png docs/note.md',
      ]);

      host.emit({ kind: 'settled', relPath: 'docs/image.png', finalPath: 'docs/image-1.png' });
      await vi.advanceTimersByTimeAsync(0);
      unmounts.abort();
      await vi.advanceTimersByTimeAsync(0);

      expect(host.leases).toEqual([
        'take docs/image.png docs/note.md',
        'take docs/other.png docs/note.md',
        'release docs/image.png docs/note.md',
        'release docs/other.png docs/note.md',
      ]);
    });

    test('an upload with no follower never takes the page link fix from the daemon', async () => {
      host = installDesktopCloudHost({ bound: true });
      host.answer({ ok: true, path: 'docs/cover.png', deduped: false });

      const pending = uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });
      await untilWaitingForCreated();
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      await pending;

      expect(host.leases).toEqual([]);
    });

    test('stops reporting moves once the follower’s lifetime ends', async () => {
      host = installDesktopCloudHost({ bound: true });
      host.answer({ ok: true, path: 'docs/image.png', deduped: false });
      const moves: [string, string][] = [];
      const lifetime = new AbortController();
      const pending = uploadFile(coverFile(), ['image/png'], {
        documentPath: 'docs/note.md',
        follow: { signal: lifetime.signal, onMoved: (from, to) => moves.push([from, to]) },
      });
      await untilWaitingForCreated();
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      await pending;

      lifetime.abort();
      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/image.png',
        reservedPath: 'docs/pasted-20261005-120000.png',
        uploadId: 'u1',
        deduped: false,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(moves).toEqual([]);
    });
  });

  test('a cloud dedupe at create is final: later events for that file move nothing', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/image.png', deduped: false });
    const moves: [string, string][] = [];
    const pending = uploadFile(coverFile(), ['image/png'], {
      documentPath: 'docs/note.md',
      follow: {
        signal: new AbortController().signal,
        onMoved: (from, to) => moves.push([from, to]),
      },
    });
    await untilWaitingForCreated();
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/image.png',
      reservedPath: 'docs/existing.png',
      uploadId: null,
      deduped: true,
    });
    expect(await pending).toEqual({ url: '/docs/existing.png' });

    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/image.png',
      reservedPath: 'docs/image-1.png',
      uploadId: 'u2',
      deduped: false,
    });
    await Promise.resolve();

    expect(moves).toEqual([]);
  });

  test('a same-bytes file already in the folder resolves to its path at once without waiting for the daemon', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/cover.png', deduped: true });

    const result = await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });

    expect(result).toEqual({ url: '/docs/cover.png' });
    expect(host.statusListenerCount()).toBe(0);
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'existing' }]);
  });

  test.for([
    [
      'name-refused',
      { ok: false, reason: 'name-refused', nameReason: 'trailing-space' },
      'refused',
      '“cover.png” ends in a space, which a file name cannot. Rename the file and add it again.',
    ],
    [
      'reserved-path name-refused',
      { ok: false, reason: 'name-refused', nameReason: 'reserved-path' },
      'refused',
      'cover.png would go in a folder the brain reserves, so it was not uploaded. Add it to a different folder.',
    ],
    [
      'too-large',
      { ok: false, reason: 'too-large', maxSize: 20 * MIB },
      'refused',
      'cover.png is larger than the 20 MiB upload limit. Choose a smaller file, or make this one smaller and add it again.',
    ],
    ['folder-missing', { ok: false, reason: 'folder-missing' }, 'refused', 'The folder is missing'],
    [
      'staging-unavailable',
      { ok: false, reason: 'staging-unavailable' },
      'refused',
      "You're signed out of this brain. Sign in again to reconnect.",
    ],
    ['disk', { ok: false, reason: 'disk' }, 'refused', 'The file could not be saved. Try again.'],
    [
      'unreadable',
      { ok: false, reason: 'unreadable' },
      'file-unreadable',
      "Couldn't read cover.png. It may have been moved, deleted, or not finished downloading. Try adding it again.",
    ],
  ] as const)(
    'with a bound folder a %s refusal reaches the caller naming the file',
    async ([, refusal, kind, copy]) => {
      host = installDesktopCloudHost({ bound: true });
      host.answer(refusal);

      const failure = await failureOf(
        uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
      );

      expect(failure).toBeInstanceOf(UploadFailedError);
      expect(failure).toMatchObject({ kind });
      expect((failure as Error).message).toBe(copy);
    },
  );

  test('with a bound folder a file over 100 MiB that fits the advertised limit is handed to Desktop', async () => {
    advertiseMaxSize(8 * GIB);
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'docs/cover.png', deduped: true });
    const file = coverOfSize(6 * GIB);

    const result = await uploadFile(file, ['image/png'], { documentPath: 'docs/note.md' });

    expect(result).toEqual({ url: '/docs/cover.png' });
    expect(host.writes.map((write) => write.file)).toEqual([file]);
  });

  test('with a bound folder and no advertised limits a file over 100 MiB is refused before it reaches Desktop', async () => {
    host = installDesktopCloudHost({ bound: true });

    const failure = await failureOf(
      uploadFile(coverOfSize(100 * MIB + 1), ['image/png'], { documentPath: 'docs/note.md' }),
    );

    expect(failure).toBeInstanceOf(UploadFailedError);
    expect(failure).toMatchObject({ kind: 'refused' });
    expect((failure as Error).message).toBe(
      'cover.png is larger than the 100 MiB upload limit. Choose a smaller file, or make this one smaller and add it again.',
    );
    expect(host.writes).toEqual([]);
  });

  test('with a bound folder a file over the advertised limit is refused before it reaches Desktop, naming that limit', async () => {
    advertiseMaxSize(64 * MIB);
    host = installDesktopCloudHost({ bound: true });

    const failure = await failureOf(
      uploadFile(coverOfSize(64 * MIB + 1), ['image/png'], { documentPath: 'docs/note.md' }),
    );

    expect(failure).toBeInstanceOf(UploadFailedError);
    expect(failure).toMatchObject({ kind: 'refused' });
    expect((failure as Error).message).toBe(
      'cover.png is larger than the 64 MiB upload limit. Choose a smaller file, or make this one smaller and add it again.',
    );
    expect(host.writes).toEqual([]);
  });

  test('a too-large answer from Desktop that names its own limit quotes that limit', async () => {
    advertiseMaxSize(5 * GIB);
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: false, reason: 'too-large', maxSize: 20 * MIB });

    const failure = await failureOf(
      uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
    );

    expect(host.writes).toHaveLength(1);
    expect(failure).toMatchObject({ kind: 'refused' });
    expect((failure as Error).message).toBe(
      'cover.png is larger than the 20 MiB upload limit. Choose a smaller file, or make this one smaller and add it again.',
    );
  });

  test('a window that cannot read its folder state still hands the cover to the Desktop write call and never uploads it itself', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.failFolderStateReads(new Error('the folder-state handler is gone'));
    host.answer({ ok: true, path: 'docs/cover.png', deduped: true });
    const cloud = lifecycleCloud({ folder: 'assets' });
    globalThis.fetch = cloud.fetch;

    const result = await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });

    expect(result).toEqual({ url: '/docs/cover.png' });
    expect(host.writes).toHaveLength(1);
    expect(cloud.routes).toEqual([]);
  });

  test('without a bound folder the cover is handed to the Desktop write call to stage, never to the per-tab queue', async () => {
    host = installDesktopCloudHost({ bound: false });
    host.answer({ ok: true, path: 'docs/cover.png', deduped: true });
    const cloud = lifecycleCloud({ folder: 'assets' });
    globalThis.fetch = cloud.fetch;

    const result = await uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' });

    expect(result).toEqual({ url: '/docs/cover.png' });
    expect(host.writes.map((call) => call.target.parentPath)).toEqual(['docs/note.md']);
    expect(cloud.routes).toEqual([]);
  });

  test('without a bound folder a write call refused because the account is signed out fails the cover and never falls back to the per-tab queue', async () => {
    host = installDesktopCloudHost({ bound: false });
    host.answer({ ok: false, reason: 'staging-unavailable' });
    const cloud = lifecycleCloud({ folder: 'assets' });
    globalThis.fetch = cloud.fetch;

    const failure = await failureOf(
      uploadFile(coverFile(), ['image/png'], { documentPath: 'docs/note.md' }),
    );

    expect(failure).toBeInstanceOf(UploadFailedError);
    expect((failure as Error).message).toBe(
      "You're signed out of this brain. Sign in again to reconnect.",
    );
    expect(host.writes).toHaveLength(1);
    expect(cloud.routes).toEqual([]);
  });
});

test('a single-file preview refuses a cover before it reaches the network', async () => {
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;
  const pending = uploadFile(coverFile(), [], { documentPath: 'note.md', singleFile: true });
  await expect(pending).rejects.toMatchObject({ kind: 'single-file-mode' });
  expect(cloud.routes).toEqual([]);
});

test('a stored name with # or % comes back encoded so Src keeps naming the file', async () => {
  globalThis.fetch = lifecycleCloud({ folder: 'docs' }).fetch;
  const file = new File([new TextEncoder().encode('%PDF-1.4\n')], 'weekend #checklist 100%.pdf', {
    type: 'application/pdf',
  });
  const result = await uploadFile(file, ['application/pdf'], { documentPath: 'docs/note.md' });
  expect(result).toEqual({ url: '/docs/weekend %23checklist 100%25.pdf' });
});

test('a cover upload keeps the stored path as written, since cover values are paths, not URLs', async () => {
  globalThis.fetch = lifecycleCloud({ folder: 'assets/Q&A 100%' }).fetch;
  const result = await uploadFile(coverFile(), ['image/png'], {
    documentPath: 'docs/note.md',
    entry: 'cover',
  });
  expect(result).toEqual({ url: '/assets/Q&A 100%/cover.png' });
});
