import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Editor, Extension } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { registerEditor, unregisterEditor } from '../active-editor.ts';
import {
  __resetCacheForTests,
  claimTiptapEditor,
  mountTiptapEditor,
  releaseTiptapEditor,
  subscribePoolEviction,
} from '../editor-cache.ts';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { ProviderPool } from '../provider-pool.test-helper.ts';
import {
  assetBytes,
  completedUploadAnswer,
  createdUploadAnswer,
  localUploadIds,
  TEST_UPLOADS,
  testUploadClient,
  testUploadId,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests, createCloudUploadQueue } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';
import { UploadFailedError } from './upload-failure.ts';
import { uploadFile } from './upload-file.ts';

const warnings: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        if (tone === 'warning') warnings.push(renderedMessageText(title));
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const PAGE = 'docs/note.md';
const RENAMED = 'docs/renamed.md';
const BYTES = assetBytes('png');
const DROPPED = ['r00.png', 'r01.png', 'r02.png', 'r03.png', 'r04.png', 'r05.png', 'r06.png'];
const UPLOADING_AT_ONCE = 5;
const CACHED_PAGE_BYTES = 1_000;
const UNCACHED_PAGE_BYTES = 8_000_001;

function cancelledByRename(file: string): string {
  return `Upload of ${file} was cancelled because the page was moved or renamed. Add it again.`;
}

function cancelledByLeaving(file: string): string {
  return `Upload of ${file} was cancelled because you left the page.`;
}

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function cloudHoldingParts() {
  const parts = Promise.withResolvers<void>();
  const log: string[] = [];
  const names = new Map<string, string>();
  const fetch = async (input: RequestInfo | URL, init: RequestInit) => {
    const url = new URL(localUploadIds(String(input)), 'https://project.test');
    log.push(localUploadIds(uploadRoute(input, init)));
    if (init.method === 'POST' && url.pathname === TEST_UPLOADS) {
      const { target, size } = JSON.parse(String(init.body)) as {
        target: { name: string };
        size: number;
      };
      const local = `u${names.size + 1}`;
      names.set(local, target.name);
      return Response.json(
        createdUploadAnswer(testUploadId(local), {
          path: `docs/${target.name}`,
          name: target.name,
          size,
        }),
        { status: 201 },
      );
    }
    if (init.method === 'PUT') {
      await parts.promise;
      return Response.json({
        partNumber: 1,
        size: new Uint8Array(init.body as Uint8Array).byteLength,
      });
    }
    const completed = url.pathname.match(/uploads\/(u\d+)\/complete$/);
    if (init.method === 'POST' && completed) {
      const name = names.get(completed[1] ?? '') ?? 'missing.png';
      return Response.json(
        completedUploadAnswer(testUploadId(completed[1] ?? ''), {
          path: `docs/${name}`,
          name,
          size: BYTES.byteLength,
          etag: '"sha256-x"',
          digest: {
            kind: 'sha256',
            value: new Uint8Array(await crypto.subtle.digest('SHA-256', BYTES)).toHex(),
          },
        }),
      );
    }
    if (init.method === 'DELETE' || url.pathname.endsWith('/end'))
      return Response.json({ uploadId: 'ended', status: 'incomplete' });
    return new Response('unexpected', { status: 500 });
  };
  return {
    fetch,
    partsInFlight: () => log.filter((line) => line.startsWith('PUT')).length,
    releaseParts: () => parts.resolve(),
  };
}

function openPage(bytes: number) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const entry = mountTiptapEditor({
    docName: PAGE,
    container,
    sizeStats: { viewCount: 0, bytes },
    factory: (element) => {
      const editor = new Editor({
        element,
        extensions: [...sharedExtensions, uploadDecoration],
        content: '<p>body</p>',
      });
      setEditorDocName(editor, PAGE);
      const ydoc = new Y.Doc();
      return {
        editor,
        ydoc,
        ytext: ydoc.getText('source'),
        provider: { destroy: () => undefined } as unknown as HocuspocusProvider,
      };
    },
  });
  const owner = {};
  claimTiptapEditor(entry, owner);
  return { editor: entry.editor, leave: () => releaseTiptapEditor(entry, owner) };
}

function linkedFiles(editor: Editor): string[] {
  const sources: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent') return true;
    const props = node.attrs.props as Record<string, unknown>;
    if (typeof props.src === 'string') sources.push(props.src);
    return true;
  });
  return sources;
}

async function dropMoreFilesThanUploadAtOnce(bytes = CACHED_PAGE_BYTES) {
  const cloud = cloudHoldingParts();
  __resetCloudUploadQueueForTests(
    createCloudUploadQueue({ client: testUploadClient(cloud.fetch), sleep: async () => undefined }),
  );
  const pool = new ProviderPool(3, 'ws://localhost:1/collab');
  onTestFinished(() => pool.dispose());
  pool.setActivityDocNames(new Set([PAGE]));
  pool.open(PAGE);
  pool.setActive(PAGE);
  onTestFinished(subscribePoolEviction(pool));
  const page = openPage(bytes);
  const drops = DROPPED.map((name) =>
    uploadAndInsert(
      new File([BYTES], name, { type: 'image/png' }),
      page.editor,
      page.editor.state.selection.from,
    ),
  );
  onTestFinished(async () => {
    cloud.releaseParts();
    await Promise.allSettled(drops);
  });
  await vi.waitFor(() => expect(cloud.partsInFlight()).toBe(UPLOADING_AT_ONCE));
  expect(linkedFiles(page.editor)).toHaveLength(UPLOADING_AT_ONCE);
  return { cloud, pool, page, drops };
}

beforeEach(() => {
  warnings.length = 0;
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/${PAGE}`);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  __resetCacheForTests();
  setBrowserBrainEntryAccess(null);
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', '/');
});

test('renaming the open page while files wait to upload never tells the person they left the page', async () => {
  const { cloud, pool, page, drops } = await dropMoreFilesThanUploadAtOnce();

  await pool.renameAndClearPersistence(PAGE, RENAMED);
  expect(page.editor.isDestroyed).toBe(true);
  cloud.releaseParts();
  await Promise.all(drops);

  expect(warnings.filter((warning) => warning.includes('because you left the page'))).toEqual([]);
});

test('leaving the open page while files wait to upload keeps every upload, with no notice', async () => {
  const { cloud, page, drops } = await dropMoreFilesThanUploadAtOnce();

  page.leave();
  cloud.releaseParts();
  await Promise.all(drops);

  expect(page.editor.isDestroyed).toBe(false);
  expect(warnings).toEqual([]);
  expect(linkedFiles(page.editor)).toHaveLength(DROPPED.length);
});

test('renaming the open page while files wait to upload tells the person the rename cancelled each waiting file', async () => {
  const { cloud, pool, page, drops } = await dropMoreFilesThanUploadAtOnce();

  await pool.renameAndClearPersistence(PAGE, RENAMED);
  expect(page.editor.isDestroyed).toBe(true);
  cloud.releaseParts();
  await Promise.all(drops);

  expect(warnings.toSorted()).toEqual(['r05.png', 'r06.png'].map(cancelledByRename));
});

test('renaming a page too large to keep cached while files wait to upload tells the person the rename cancelled each waiting file', async () => {
  const { cloud, pool, page, drops } = await dropMoreFilesThanUploadAtOnce(UNCACHED_PAGE_BYTES);

  await pool.renameAndClearPersistence(PAGE, RENAMED);
  expect(page.editor.isDestroyed).toBe(false);
  page.leave();
  expect(page.editor.isDestroyed).toBe(true);
  cloud.releaseParts();
  await Promise.all(drops);

  expect(warnings.toSorted()).toEqual(['r05.png', 'r06.png'].map(cancelledByRename));
});

test('closing the open page while files wait to upload tells the person they left the page, once for each waiting file', async () => {
  const { cloud, pool, page, drops } = await dropMoreFilesThanUploadAtOnce();

  pool.close(PAGE);
  expect(page.editor.isDestroyed).toBe(true);
  cloud.releaseParts();
  await Promise.all(drops);

  expect(warnings.toSorted()).toEqual(['r05.png', 'r06.png'].map(cancelledByLeaving));
});

test('renaming the open page while its cover waits to upload says the rename cancelled the cover', async () => {
  const cloud = cloudHoldingParts();
  __resetCloudUploadQueueForTests(
    createCloudUploadQueue({ client: testUploadClient(cloud.fetch), sleep: async () => undefined }),
  );
  const pool = new ProviderPool(3, 'ws://localhost:1/collab');
  onTestFinished(() => pool.dispose());
  pool.setActivityDocNames(new Set([PAGE]));
  pool.open(PAGE);
  pool.setActive(PAGE);
  onTestFinished(subscribePoolEviction(pool));
  const page = openPage(CACHED_PAGE_BYTES);
  registerEditor(PAGE, page.editor);
  onTestFinished(() => unregisterEditor(PAGE, page.editor));
  const failure = uploadFile(new File([BYTES], 'cover.png', { type: 'image/png' }), ['image/png'], {
    docName: PAGE,
    entry: 'cover',
  }).then(
    () => null,
    (error: unknown) => error,
  );
  onTestFinished(async () => {
    cloud.releaseParts();
    await failure;
  });
  await vi.waitFor(() => expect(cloud.partsInFlight()).toBe(1));

  await pool.renameAndClearPersistence(PAGE, RENAMED);
  expect(page.editor.isDestroyed).toBe(true);

  const error = await failure;
  expect(error).toBeInstanceOf(UploadFailedError);
  expect((error as UploadFailedError).message).toBe(cancelledByRename('cover.png'));
});
