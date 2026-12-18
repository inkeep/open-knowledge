import { MarkdownManager } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { createWikiEmbedResolver } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import { createElement } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainAnswerFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { pageExtensionOf } from '@/lib/listed-entry';
import type { Notice } from '@/lib/toast';
import { toast } from '@/lib/toast';
import { assetItem, documentItem } from '@/test-utils/file-items.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { dispatchPaste } from '../clipboard/paste-event.test-helper.ts';
import { assetPathOfSrc } from '../components/asset-upload-view.ts';
import { setEditorPath } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { effectiveWikiEmbedSrc } from '../wiki-embed-target.ts';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
  localUploadIds,
  TEST_UPLOADS,
  uploadRefusal,
} from './cloud-lifecycle.test-helper.ts';
import type { CloudMarkdownImporter } from './cloud-markdown-import.ts';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
  hasPendingCloudUploads,
} from './cloud-upload-queue.ts';
import { admitAssetUpload, uploadAndInsert, uploadDecorationPlugin } from './index.ts';
import { unreadableFile } from './unreadable-file.test-helper.ts';

const { errors, infos, uploadWork } = vi.hoisted(() => ({
  errors: [] as string[],
  infos: [] as string[],
  uploadWork: [] as Promise<unknown>[],
}));

function trackUploadWork<T>(operation: Promise<T>): Promise<T> {
  uploadWork.push(operation);
  return operation;
}

vi.mock(import('@inkeep/openknowledge-core/uploads'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runUpload: (...args: Parameters<typeof actual.runUpload>) =>
      trackUploadWork(actual.runUpload(...args)),
    createUploadClient: (...args: Parameters<typeof actual.createUploadClient>) => {
      const client = actual.createUploadClient(...args);
      return {
        ...client,
        end: (...args: Parameters<typeof client.end>) => trackUploadWork(client.end(...args)),
        delete: (...args: Parameters<typeof client.delete>) =>
          trackUploadWork(client.delete(...args)),
      };
    },
  };
});

vi.mock(import('./index.ts'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    uploadAndInsert: (...args: Parameters<typeof actual.uploadAndInsert>) =>
      trackUploadWork(actual.uploadAndInsert(...args)),
  };
});

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: (notice: Notice) => {
        if (notice.tone === 'error') errors.push(renderedMessageText(notice.title));
        if (notice.tone === 'info') infos.push(renderedMessageText(notice.title));
        return actual.toast.show(notice);
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const editors: { editor: Editor; host: HTMLElement }[] = [];
const desktopHosts: DesktopCloudHost[] = [];

function mountDesktopCloudHost(): DesktopCloudHost {
  const host = installDesktopCloudHost({ bound: true });
  desktopHosts.push(host);
  return host;
}

async function joinUploads(): Promise<void> {
  const results: PromiseSettledResult<unknown>[] = [];
  for (let start = 0; start < uploadWork.length; ) {
    const batch = uploadWork.slice(start);
    start += batch.length;
    results.push(...(await Promise.allSettled(batch)));
  }
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  expect(hasPendingCloudUploads()).toBe(false);
}

function holdPartReply(cloud: ReturnType<typeof lifecycleCloud>, part: string) {
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  onTestFinished(() => held.resolve());
  globalThis.fetch = async (input, init) => {
    const response = await cloud.fetch(input, init);
    if (init?.method === 'PUT' && localUploadIds(String(input)).endsWith(part)) {
      entered.resolve();
      await held.promise;
    }
    return response;
  };
  return { entered: entered.promise, release: held.resolve };
}

function mountUploadEditor(documentPath = 'docs/note.md'): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, uploadDecoration],
    content: '<p>body</p>',
  });
  editors.push({ editor, host });
  setEditorPath(editor, documentPath);
  return editor;
}

function markdownOf(editor: Editor): string {
  return mdManager.serialize(editor.getJSON());
}

function skeletons(): NodeListOf<Element> {
  return document.querySelectorAll('[data-upload-widget="loading"]');
}

beforeEach(({ onTestFinished, signal }) => {
  onTestFinished(() => {
    __resetCloudUploadQueueForTests();
    __resetFileOpsCapabilityStoreForTests();
    setBrowserBrainId(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
    uploadWork.length = 0;
  });
  onTestFinished(() => {
    for (const { editor, host } of editors.splice(0)) {
      editor.destroy();
      host.remove();
    }
    for (const host of desktopHosts.splice(0)) host.uninstall();
  });
  onTestFinished(async () => {
    if (hasPendingCloudUploads()) {
      cloudUploadQueue().stopAll();
      await joinUploads();
    }
  });
  onTestFinished(async () => {
    if (signal.aborted && hasPendingCloudUploads()) cloudUploadQueue().stopAll();
    await joinUploads();
  });
  toast.clearAll();
  errors.length = 0;
  infos.length = 0;
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  installTestCloudUploadQueue();
  vi.stubGlobal('fetch', () => {
    throw new Error('uploadAndInsert reached the network for a file it could never hash');
  });
});

test('the cloud drop door creates an upload carrying the name and parent document it built', async () => {
  const editor = mountUploadEditor();
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;

  await uploadAndInsert(
    new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
    editor,
    editor.state.selection.from,
  );

  expect(cloud.routes).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `POST ${TEST_UPLOADS}/u1/complete`,
  ]);
  expect(cloud.createBodies[0]).toMatchObject({
    target: { kind: 'new', name: 'gate.png', parentDocumentPath: 'docs/note.md' },
  });
  expect(errors).toEqual([]);
  expect(markdownOf(editor)).toBe('<img src="/docs/gate.png" />\n\nbody\n');
});

test('a JPEG named like a PNG is created under its own name and linked into the document under it', async () => {
  const editor = mountUploadEditor();
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;

  await uploadAndInsert(
    new File([assetBytes('jpeg')], 'photo.png', { type: 'image/png' }),
    editor,
    editor.state.selection.from,
  );

  expect(cloud.createBodies[0]).toMatchObject({
    target: { kind: 'new', name: 'photo.png', parentDocumentPath: 'docs/note.md' },
    contentType: 'image/jpeg',
  });
  expect(errors).toEqual([]);
  expect(markdownOf(editor)).toBe('<img src="/docs/photo.png" />\n\nbody\n');
});

test('text bytes named like an image are created under that name as text and linked under it', async () => {
  const editor = mountUploadEditor();
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;

  await uploadAndInsert(
    new File(['just some notes'], 'notes.png', { type: 'image/png' }),
    editor,
    editor.state.selection.from,
  );

  expect(cloud.routes).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `POST ${TEST_UPLOADS}/u1/complete`,
  ]);
  expect(cloud.createBodies[0]).toMatchObject({
    target: { name: 'notes.png' },
    contentType: 'text/plain',
  });
  expect(errors).toEqual([]);
  expect(skeletons()).toHaveLength(0);
  expect(markdownOf(editor)).toBe('<img src="/docs/notes.png" />\n\nbody\n');
});

test('a dropped file whose name holds a bidi control is linked under its exact name, its visible text escaped', async () => {
  const editor = mountUploadEditor();
  const cloud = lifecycleCloud();
  globalThis.fetch = cloud.fetch;
  const stored = 'drop\u202Efdp.exe';

  await uploadAndInsert(new File(['MZ'], stored), editor, editor.state.selection.from);

  const links: { text: string; href: unknown }[] = [];
  editor.state.doc.descendants((node) => {
    const link = node.marks.find((mark) => mark.type.name === 'link');
    if (node.isText && link !== undefined)
      links.push({ text: node.text ?? '', href: link.attrs.href });
  });
  expect(cloud.createBodies[0]).toMatchObject({ target: { name: stored } });
  expect(links).toEqual([{ text: 'drop\\u202efdp.exe', href: stored }]);
  expect(errors).toEqual([]);
});

test('the skeleton shown while a file uploads names it with a bidi control escaped', async () => {
  const editor = mountUploadEditor();
  const cloud = lifecycleCloud();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onTestFinished(() => release());
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    await held;
    return cloud.fetch(input, init);
  }) as typeof fetch;

  const uploading = uploadAndInsert(
    new File(['MZ'], 'drop‮fdp.exe'),
    editor,
    editor.state.selection.from,
  );
  await vi.waitFor(() => expect(skeletons()).toHaveLength(1));

  expect(skeletons()[0]?.getAttribute('aria-label')).toBe('Uploading drop\\u202efdp.exe');
  release();
  await uploading;
});

function fileDoors(editor: Editor) {
  return editor.extensionManager.extensions.find((extension) => extension.name === 'fileHandler')
    ?.options as {
    onDrop: (editor: Editor, files: File[], pos: number) => void;
  };
}

describe('the cloud paste and drop doors', () => {
  test('a pasted file is created asking for paste naming and a dropped one without it', async ({
    signal,
  }) => {
    const editor = mountUploadEditor();
    const cloud = lifecycleCloud();
    globalThis.fetch = cloud.fetch;
    const png = () => new File([assetBytes('png')], 'image.png', { type: 'image/png' });

    dispatchPaste(editor, {}, [png()]);
    await vi.waitFor(() => expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u1/complete`));
    signal.throwIfAborted();
    fileDoors(editor).onDrop(editor, [png()], editor.state.selection.from);
    await vi.waitFor(() => expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u2/complete`));
    await joinUploads();

    expect(cloud.createBodies).toMatchObject([
      { target: { kind: 'new', name: 'image.png', naming: 'paste' } },
      { target: { kind: 'new', name: 'image.png' } },
    ]);
    expect(cloud.createBodies[1]).not.toHaveProperty('target.naming');
    expect(errors).toEqual([]);
  });
});

describe('the local paste and drop doors', () => {
  test('a pasted file asks for paste naming and a dropped one asks for none', async ({
    signal,
  }) => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    const cloud = lifecycleCloud({ folder: 'docs' });
    const hold = holdPartReply(cloud, '/u2/parts/1');
    const editor = mountUploadEditor();
    const png = () => new File([assetBytes('png')], 'image.png', { type: 'image/png' });

    dispatchPaste(editor, {}, [png()]);
    await vi.waitFor(() => expect(cloud.createBodies).toHaveLength(1));
    await vi.waitFor(() => expect(skeletons()).toHaveLength(0));
    signal.throwIfAborted();
    fileDoors(editor).onDrop(editor, [png()], editor.state.selection.from);
    await vi.waitFor(() => expect(cloud.createBodies).toHaveLength(2));
    await vi.waitFor(() => expect(skeletons()).toHaveLength(0));
    await hold.entered;
    expect(hasPendingCloudUploads()).toBe(true);
    hold.release();
    await joinUploads();

    expect(cloud.createBodies.map(({ target }) => target)).toEqual([
      {
        kind: 'new',
        name: 'image.png',
        parentDocumentPath: 'docs/note.md',
        naming: 'paste',
      },
      { kind: 'new', name: 'image.png', parentDocumentPath: 'docs/note.md' },
    ]);
    expect(errors).toEqual([]);
  });
});

describe('a local brain while the browser reports no network', () => {
  test('a dropped file still uploads to this computer', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    __resetCloudUploadQueueForTests();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const cloud = lifecycleCloud({ folder: 'docs' });
    globalThis.fetch = cloud.fetch;
    const editor = mountUploadEditor();

    fileDoors(editor).onDrop(
      editor,
      [new File([assetBytes('png')], 'image.png', { type: 'image/png' })],
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(skeletons()).toHaveLength(0));

    await vi.waitFor(() =>
      expect(cloud.routes.map((route) => route.split(' ')[0])).toEqual(['POST', 'PUT', 'POST']),
    );
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
    await joinUploads();
    expect(errors).toEqual([]);
  });
});

describe('a Markdown file dropped into the editor', () => {
  type ImportAnswer = Extract<
    Awaited<ReturnType<CloudMarkdownImporter['importDocument']>>,
    { ok: true }
  >['value'];

  function importerAnswering(...answers: (ImportAnswer | Error)[]) {
    const requested: { path: string; text: string }[] = [];
    const importer: CloudMarkdownImporter = {
      attachmentFolderPath: async () => './',
      importDocument: async (path, bytes) => {
        requested.push({ path, text: new TextDecoder().decode(bytes) });
        const answer = answers.shift();
        if (answer === undefined) throw new Error('no answer scripted');
        if (answer instanceof Error) throw answer;
        return { ok: true, status: 201, value: answer };
      },
    };
    return { importer, requested };
  }

  test('on the cloud each drop links to the page name the import chose, not the dropped name', async ({
    signal,
  }) => {
    const { importer, requested } = importerAnswering(
      documentItem('docs/Q&A (draft).md'),
      documentItem('docs/Q&A (draft)-1.md'),
    );
    installTestCloudUploadQueue(importer);
    const editor = mountUploadEditor();
    const drop = (text: string) =>
      uploadAndInsert(new File([text], 'Q&A (draft).md'), editor, editor.state.selection.from);

    await drop('# First\n');
    signal.throwIfAborted();
    await drop('# Second\n');

    expect(requested).toEqual([
      { path: 'docs/Q&A (draft).md', text: '# First\n' },
      { path: 'docs/Q&A (draft).md', text: '# Second\n' },
    ]);
    expect(errors).toEqual([]);
    expect(skeletons()).toHaveLength(0);
    expect(markdownOf(editor)).toBe('[[docs/Q&A (draft).md]][[docs/Q&A (draft)-1.md]]body\n');
  });

  test('on the cloud a dropped shell script is imported as a document, as a Markdown file is, and linked by its file name', async () => {
    const { importer, requested } = importerAnswering(documentItem('docs/run.sh'));
    installTestCloudUploadQueue(importer);
    const editor = mountUploadEditor();

    await uploadAndInsert(
      new File(['#!/bin/sh\necho hi\n'], 'run.sh'),
      editor,
      editor.state.selection.from,
    );

    expect(requested).toEqual([{ path: 'docs/run.sh', text: '#!/bin/sh\necho hi\n' }]);
    expect(errors).toEqual([]);
    expect(markdownOf(editor)).toBe('[run.sh](run.sh)body\n');
  });

  test('on the cloud a drop the import kept as a read-only file links to the file', async () => {
    const { importer } = importerAnswering(assetItem('docs/big.md'));
    installTestCloudUploadQueue(importer);
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Big\n'], 'big.md'), editor, editor.state.selection.from);

    expect(errors).toEqual([]);
    expect(markdownOf(editor)).toBe('[big.md](big.md)body\n');
  });

  test('on the cloud a drop whose page could not be created inserts no link and says why', async () => {
    const { importer } = importerAnswering(new Error('the import broke'));
    installTestCloudUploadQueue(importer);
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Notes\n'], 'notes.md'), editor, editor.state.selection.from);

    expect(errors).toEqual(['Upload failed']);
    expect(skeletons()).toHaveLength(0);
    expect(markdownOf(editor)).toBe('body\n');
  });

  test('on a local brain the drop stores the file as written and links it as a page', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    globalThis.fetch = lifecycleCloud({ storesPagesAsDocuments: true }).fetch;
    installTestCloudUploadQueue(undefined, () => false);
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Notes\n'], 'notes.md'), editor, editor.state.selection.from);

    expect(errors).toEqual([]);
    expect(markdownOf(editor)).toBe('[[docs/notes.md]]body\n');
  });

  test('on a local brain a page refused when its upload completes leaves no link behind', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    const local = lifecycleCloud({ storesPagesAsDocuments: true });
    globalThis.fetch = (async (input, init) =>
      String(input).endsWith('/complete')
        ? Response.json(
            { defined: true, code: 'DOCUMENT_ALREADY_EXISTS', message: 'Refused' },
            { status: 409 },
          )
        : local.fetch(input, init)) as typeof fetch;
    installTestCloudUploadQueue(undefined, () => false);
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Notes\n'], 'notes.md'), editor, editor.state.selection.from);

    expect(errors).toHaveLength(1);
    expect(skeletons()).toHaveLength(0);
    expect(markdownOf(editor)).toBe('body\n');
  });
});

describe('the Desktop paste and drop doors', () => {
  test.each([
    ['secret-path', '.envrc'],
    ['folder-ignored', 'debug.log'],
  ] as const)(
    'a Desktop %s refusal names the file and inserts no link',
    async (nameReason, name) => {
      const host = mountDesktopCloudHost();
      host.answer({ ok: false, reason: 'name-refused', nameReason });
      const info = vi.spyOn(console, 'info');
      const editor = mountUploadEditor();

      await uploadAndInsert(new File(['x\n'], name), editor, editor.state.selection.from);

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(name);
      expect(markdownOf(editor)).toBe('body\n');
      const lines = info.mock.calls
        .map(([line]) =>
          typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null,
        )
        .filter((line): line is Record<string, unknown> => line !== null);
      const attempt = lines.find((line) => line.event === 'ok-upload-attempt');
      expect(lines.filter((line) => line.event === 'ok-upload-failed')).toEqual([
        expect.objectContaining({
          uploadId: attempt?.uploadId,
          route: 'daemon',
          reason: 'refused',
        }),
      ]);
    },
  );
});

test('a file whose bytes cannot be read clears the skeleton and reports it as unreadable', async () => {
  const editor = mountUploadEditor();
  await uploadAndInsert(unreadableFile('photo.png'), editor, editor.state.selection.from);

  expect(skeletons()).toHaveLength(0);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("Couldn't read photo.png");
});

describe('an upload whose exact name already holds its bytes', () => {
  const REUSE_MSGID = 'Already at {assetContentPath} — reusing.';

  test('the cloud queue says the existing file is reused and links it', async () => {
    const editor = mountUploadEditor();
    const cloud = lifecycleCloud({ holdsSameBytesAtName: true });
    globalThis.fetch = cloud.fetch;

    await uploadAndInsert(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(cloud.routes).toEqual([`POST ${TEST_UPLOADS}`]);
    expect(infos).toEqual([REUSE_MSGID.replace('{assetContentPath}', 'docs/gate.png')]);
    expect(errors).toEqual([]);
    expect(markdownOf(editor)).toBe('<img src="/docs/gate.png" />\n\nbody\n');
  });
});

describe('the editor drop and paste doors on a server that does or does not accept uploads', () => {
  const requested: string[] = [];
  const STORAGE_BRAIN_ID = '12345678-1234-4234-8234-123456789012';
  const BRAIN_READ_PATH = `/v1/brains/${STORAGE_BRAIN_ID}`;
  let brainRead: ReturnType<typeof brainAnswerFor> | null = null;
  const isBrainRead = (url: string) => new URL(url, location.href).pathname === BRAIN_READ_PATH;

  function pngs(...names: string[]): File[] {
    return names.map((name) => new File([assetBytes('png')], name, { type: 'image/png' }));
  }

  beforeEach(() => {
    requested.length = 0;
    brainRead = null;
    window.history.replaceState(null, '', '/#/docs/note.md');
    const cloud = lifecycleCloud();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(String(input));
      if (brainRead !== null && isBrainRead(String(input))) return Response.json(brainRead);
      return cloud.fetch(input, init);
    }) as typeof fetch;
  });

  function uploadRequests(): string[] {
    return requested.filter((url) => !isBrainRead(url));
  }

  async function untilPrincipalReread() {
    await vi.waitFor(() => expect(requested.filter(isBrainRead)).toHaveLength(1));
  }

  function onCloudBrainOutOf(over: 'assetStorage' | 'documentStorage') {
    window.history.replaceState(null, '', `${BRAIN_PATHNAME}/#/docs/note.md`);
    setBrowserBrainId(STORAGE_BRAIN_ID);
    const principal = brainPrincipalOverStorageLimit('editor', over);
    bindBrowserBrainPrincipal(principal);
    brainRead = brainAnswerFor(STORAGE_BRAIN_ID, principal);
  }

  test.each([
    { drop: 'two images', over: 'assetStorage', files: pngs('a.png', 'b.png') },
    {
      drop: 'a Markdown file',
      over: 'documentStorage',
      files: [new File(['# Notes'], 'notes.md', { type: 'text/markdown' })],
    },
    {
      drop: 'a Markdown file and an image',
      over: 'assetStorage',
      files: [new File(['# Notes'], 'notes.md', { type: 'text/markdown' }), ...pngs('a.png')],
    },
  ] as const)(
    'a drop of $drop, with no $over left, is refused as a whole with the storage notice and no placeholder or request',
    async ({ over, files }) => {
      onCloudBrainOutOf(over);
      renderWithI18n(createElement(BaseToaster));
      const editor = mountUploadEditor();

      fileDoors(editor).onDrop(editor, [...files], editor.state.selection.from);

      await expect
        .poll(() => shownNotices().map((notice) => notice.title))
        .toEqual(['This workspace is out of storage']);
      expect(errors).toEqual(['This workspace is out of storage']);
      expect(skeletons()).toHaveLength(0);
      expect(markdownOf(editor)).toBe('body\n');
      await untilPrincipalReread();
      expect(uploadRequests()).toEqual([]);
    },
  );

  test('the slash picker still opens over the assets limit, and the image picked from it is refused before any request', async ({
    signal,
  }) => {
    onCloudBrainOutOf('assetStorage');
    const editor = mountUploadEditor();

    renderWithI18n(createElement(BaseToaster));
    toast.show({ title: 'Previous upload', lifetime: { kind: 'until-closed' } });
    const titles = () => shownNotices().map((notice) => notice.title);
    await expect.poll(titles).toEqual(['Previous upload']);
    expect(admitAssetUpload(editor)).toBe(true);
    expect(titles()).toEqual(['Previous upload']);
    expect(errors).toEqual([]);

    signal.throwIfAborted();
    await uploadAndInsert(pngs('picked.png')[0] as File, editor, editor.state.selection.from);

    await expect.poll(titles).toEqual(['This workspace is out of storage', 'Previous upload']);
    expect(errors).toEqual(['This workspace is out of storage']);
    expect(markdownOf(editor)).toBe('body\n');
    await untilPrincipalReread();
    expect(uploadRequests()).toEqual([]);
  });

  test('a two-file drop is refused with one toast and no placeholder or request', () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false });
    const editor = mountUploadEditor();

    fileDoors(editor).onDrop(editor, pngs('a.png', 'b.png'), editor.state.selection.from);

    expect(errors).toEqual(["Files can't be uploaded on this server."]);
    expect(skeletons()).toHaveLength(0);
    expect(requested).toEqual([]);
    expect(markdownOf(editor)).toBe('body\n');
  });

  test('a paste is refused with one toast and no placeholder or request', () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false });
    const editor = mountUploadEditor();

    dispatchPaste(editor, {}, pngs('a.png'));

    expect(errors).toEqual(["Files can't be uploaded on this server."]);
    expect(skeletons()).toHaveLength(0);
    expect(requested).toEqual([]);
  });

  test('a two-file drop on a server that accepts uploads uploads both without a toast', async () => {
    const editor = mountUploadEditor();

    fileDoors(editor).onDrop(editor, pngs('a.png', 'b.png'), editor.state.selection.from);

    await vi.waitFor(() => expect(skeletons()).toHaveLength(0));
    await vi.waitFor(() =>
      expect(requested.filter((url) => url.endsWith('/complete'))).toHaveLength(2),
    );
    await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false));
    await joinUploads();
    expect(errors).toEqual([]);
    expect(markdownOf(editor)).toContain('docs/a.png');
    expect(markdownOf(editor)).toContain('docs/b.png');
  });
});

function savedImgSrc(markdown: string): string | null {
  const parsed = new DOMParser().parseFromString(markdown, 'text/html');
  return parsed.querySelector('img')?.getAttribute('src') ?? null;
}

function standardlyResolvedPath(src: string): string {
  return decodeURIComponent(new URL(src, 'https://elsewhere.example/notes/page.html').pathname);
}

describe('a dropped image whose name standard HTML parsing would alter', () => {
  test.each([
    ['a trailing space', 'drop-shot.png ', '/docs/drop-shot.png%20'],
    ['a leading space', ' drop-shot.png', '/docs/%20drop-shot.png'],
    ['a tab', 'drop\tshot.png', '/docs/drop%09shot.png'],
    ['a percent sign', '100%41.png', '/docs/100%2541.png'],
    ['a hash and a question mark', 'take #2?.png', '/docs/take %232%3F.png'],
    ['an ampersand and a quote', 'r&d "final".png', '/docs/r%26d %22final%22.png'],
  ])(
    'with %s saves a src that a standard parser and Open Knowledge both read as the stored name',
    async (_label, name, savedSrc) => {
      const editor = mountUploadEditor();
      const cloud = lifecycleCloud();
      globalThis.fetch = cloud.fetch;

      await uploadAndInsert(
        new File([assetBytes('png')], name, { type: 'image/png' }),
        editor,
        editor.state.selection.from,
      );

      expect(errors).toEqual([]);
      const stored = `docs/${name}`;
      const markdown = markdownOf(editor);
      expect(markdown).toBe(`<img src="${savedSrc}" />\n\nbody\n`);
      expect(standardlyResolvedPath(savedImgSrc(markdown) ?? '')).toBe(`/${stored}`);

      const reloaded = mdManager.parse(markdown).content?.[0]?.attrs?.props as
        | { src?: string }
        | undefined;
      expect(reloaded?.src).toBe(savedSrc);
      expect(assetPathOfSrc(reloaded?.src)).toBe(stored);
      expect(toDesktopAssetHref(savedSrc)).toBe(
        `/v1/brains/12345678-1234-4234-8234-123456789012/assets/download?path=${encodeURIComponent(`/${stored}`)}`,
      );
    },
  );

  test('an ordinary name, even with an inner space, keeps the plain src', async () => {
    const editor = mountUploadEditor();
    const cloud = lifecycleCloud();
    globalThis.fetch = cloud.fetch;

    await uploadAndInsert(
      new File([assetBytes('png')], 'beach sunset.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(markdownOf(editor)).toBe('<img src="/docs/beach sunset.png" />\n\nbody\n');
  });
});

describe('upload breadcrumbs in the diagnostic log', () => {
  function breadcrumbs(
    info: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } },
    event: string,
  ): Record<string, unknown>[] {
    return info.mock.calls
      .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
      .filter((entry): entry is Record<string, unknown> => entry?.event === event);
  }

  test('a file dropped on the editor logs the drop, the attempt and where the server stored it', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    const cloud = lifecycleCloud();
    const hold = holdPartReply(cloud, '/u1/parts/1');
    const info = vi.spyOn(console, 'info');
    const editor = mountUploadEditor();
    const file = new File([assetBytes('png')], 'gate.png', { type: 'image/png' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const box = editor.view.dom.querySelector('p')?.getBoundingClientRect();
    if (!box) throw new Error('the editor has no paragraph');

    editor.view.dom.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: box.left + 2,
        clientY: box.top + box.height / 2,
      }),
    );
    await vi.waitFor(() => expect(markdownOf(editor)).toContain('gate.png'));
    await hold.entered;
    expect(hasPendingCloudUploads()).toBe(true);
    hold.release();
    await joinUploads();

    expect(breadcrumbs(info, 'ok-upload-transfer')).toEqual([
      expect.objectContaining({
        entry: 'drop',
        types: 'Files',
        itemKinds: 'file',
        fileCount: 1,
        unreadableItems: 0,
      }),
    ]);
    const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
    expect(attempt).toEqual(
      expect.objectContaining({
        entry: 'drop',
        documentPath: 'docs/note.md',
        assetName: 'gate.png',
        size: file.size,
        type: 'image/png',
      }),
    );
    expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([
      expect.objectContaining({
        uploadId: attempt?.uploadId,
        route: 'cloud',
        assetPath: 'docs/gate.png',
        deduped: false,
        durationMs: expect.any(Number),
      }),
    ]);
    expect(breadcrumbs(info, 'ok-upload-failed')).toEqual([]);
  });

  test('a pasted file logs the paste and where the upload queue stored it', async () => {
    const info = vi.spyOn(console, 'info');
    const editor = mountUploadEditor();
    const cloud = lifecycleCloud();
    globalThis.fetch = cloud.fetch;

    dispatchPaste(editor, {}, [new File([assetBytes('png')], 'gate.png', { type: 'image/png' })]);
    await vi.waitFor(() => expect(breadcrumbs(info, 'ok-upload-stored')).toHaveLength(1));
    await joinUploads();

    const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
    expect(attempt).toEqual(
      expect.objectContaining({
        entry: 'paste',
        documentPath: 'docs/note.md',
        assetName: 'gate.png',
      }),
    );
    expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([
      expect.objectContaining({
        uploadId: attempt?.uploadId,
        route: 'cloud',
        assetPath: 'docs/gate.png',
        deduped: false,
      }),
    ]);
  });

  test('a file the server refuses logs a failure that joins its attempt', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    globalThis.fetch = lifecycleCloud({
      refuseCreate: () => uploadRefusal('urn:openknowledge:error:file-too-large'),
    }).fetch;
    const info = vi.spyOn(console, 'info');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const editor = mountUploadEditor();

    await uploadAndInsert(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
      { entry: 'drop' },
    );

    const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
    expect(breadcrumbs(info, 'ok-upload-failed')).toEqual([
      expect.objectContaining({
        uploadId: attempt?.uploadId,
        route: 'cloud',
        reason: 'refused',
        durationMs: expect.any(Number),
      }),
    ]);
    expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([]);
    expect(errors).toEqual(['gate.png is too large to upload.']);
  });
});

type ReloadHost = 'local' | 'cloud';

interface LinkedFile {
  readonly as: string;
  readonly file: unknown;
}

function linkedFiles(
  content: JSONContent,
  page: string,
  componentFile: (componentName: string, props: Record<string, unknown>) => unknown,
): LinkedFile[] {
  const links: LinkedFile[] = [];
  const visit = (node: JSONContent) => {
    const componentName = node.attrs?.componentName;
    if (node.type === 'jsxComponent' && typeof componentName === 'string') {
      links.push({
        as: componentName === 'WikiEmbedFile' ? 'card' : componentName,
        file: componentFile(componentName, node.attrs?.props as Record<string, unknown>),
      });
    }
    const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
    if (typeof href === 'string') {
      const path = resolveAssetBrainPath(href, page, { literal: false });
      links.push({ as: 'link', file: path === null ? href : `/${path}` });
    }
    for (const child of node.content ?? []) visit(child);
  };
  visit(content);
  return links;
}

function liveLinks(editor: Editor, page: string): LinkedFile[] {
  return linkedFiles(editor.getJSON(), page, (_componentName, props) => props.src);
}

function reopenedLinks(
  markdown: string,
  page: string,
  brainFiles: readonly string[],
  reloadHost: ReloadHost,
): LinkedFile[] {
  if (reloadHost === 'cloud') {
    const assetPaths = new Set(brainFiles);
    return linkedFiles(
      mdManager.parse(markdown, { sourcePath: page }),
      page,
      (componentName, props) => effectiveWikiEmbedSrc(componentName, props, page, { assetPaths }),
    );
  }
  return linkedFiles(
    mdManager.parse(markdown, {
      resolveEmbed: createWikiEmbedResolver(brainFiles),
      sourcePath: page,
    }),
    page,
    (_componentName, props) => props.src,
  );
}

const pdf = (name: string) => new File(['%PDF-1.4\n'], name, { type: 'application/pdf' });

describe('a file attachment dropped on a page whose sibling holds a file of the same name', () => {
  function fileSources(links: readonly LinkedFile[]): unknown[] {
    return links.filter(({ as }) => as === 'card' || as === 'link').map(({ file }) => file);
  }

  function liveFileSources(editor: Editor, documentPath: string): unknown[] {
    return fileSources(liveLinks(editor, documentPath));
  }

  function rederivedFileSources(
    markdown: string,
    documentPath: string,
    brainFiles: readonly string[],
    reloadHost: ReloadHost,
  ): unknown[] {
    return fileSources(reopenedLinks(markdown, documentPath, brainFiles, reloadHost));
  }

  test.each([
    {
      route: 'local',
      arrange: () => {
        window.history.replaceState(null, '', '/#/notes/beta.md');
        globalThis.fetch = lifecycleCloud({ folder: 'notes/beta.assets' }).fetch;
      },
    },
    {
      route: 'cloud',
      arrange: () => {
        window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/notes/beta.md`);
        globalThis.fetch = lifecycleCloud({ folder: 'notes/beta.assets' }).fetch;
      },
    },
  ] satisfies { route: ReloadHost; arrange: () => void }[])(
    'on the $route route, the page re-derived from its Markdown still embeds its own file',
    async ({ route, arrange }) => {
      arrange();
      const editor = mountUploadEditor('notes/beta.md');

      await uploadAndInsert(pdf('Untitled.pdf'), editor, editor.state.selection.from);

      expect(errors).toEqual([]);
      expect(liveFileSources(editor, 'notes/beta.md')).toEqual(['/notes/beta.assets/Untitled.pdf']);
      expect(
        rederivedFileSources(
          markdownOf(editor),
          'notes/beta.md',
          ['notes/alpha.assets/Untitled.pdf', 'notes/beta.assets/Untitled.pdf'],
          route,
        ),
      ).toEqual(['/notes/beta.assets/Untitled.pdf']);
    },
  );

  test.each([
    {
      label: 'a page named C# plan',
      reloadHost: 'local',
      page: 'notes/C# plan.md',
      file: 'report.pdf',
      sibling: 'notes/B# plan.assets/report.pdf',
      arrange: () => {
        window.history.replaceState(null, '', '/#/notes');
        globalThis.fetch = lifecycleCloud({ folder: 'notes/C# plan.assets' }).fetch;
      },
    },
    {
      label: 'a page named Why?',
      reloadHost: 'local',
      page: 'notes/Why?.md',
      file: 'report.pdf',
      sibling: 'notes/How?.assets/report.pdf',
      arrange: () => {
        window.history.replaceState(null, '', '/#/notes');
        globalThis.fetch = lifecycleCloud({ folder: 'notes/Why?.assets' }).fetch;
      },
    },
    {
      label: 'a cloud file named Is this right?.pdf',
      page: 'notes/beta.md',
      reloadHost: 'cloud',
      file: 'Is this right?.pdf',
      sibling: 'notes/alpha.assets/Is this right?.pdf',
      arrange: () => {
        window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/notes/beta.md`);
        globalThis.fetch = lifecycleCloud({ folder: 'notes/beta.assets' }).fetch;
      },
    },
  ] satisfies {
    label: string;
    page: string;
    file: string;
    sibling: string;
    reloadHost: ReloadHost;
    arrange: () => void;
  }[])(
    'for $label, which a wiki target cannot carry in a path, the page re-derived from its Markdown still links its own file',
    async ({ page, file, sibling, reloadHost, arrange }) => {
      arrange();
      const editor = mountUploadEditor(page);
      const stored = `${page.slice(0, page.length - pageExtensionOf(page).length)}.assets/${file}`;

      await uploadAndInsert(pdf(file), editor, editor.state.selection.from);

      expect(errors).toEqual([]);
      expect(liveFileSources(editor, page)).toEqual([`/${stored}`]);
      expect(rederivedFileSources(markdownOf(editor), page, [sibling, stored], reloadHost)).toEqual(
        [`/${stored}`],
      );
    },
  );

  test('after the Desktop daemon moves the linked file, the page re-derived from its Markdown still embeds it', async () => {
    const daemon = mountDesktopCloudHost();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    daemon.answer({ ok: true, path: 'notes/gamma.assets/report.pdf', deduped: false });
    const editor = mountUploadEditor('notes/gamma.md');
    onTestFinished(() => editor.destroy());

    const done = uploadAndInsert(pdf('report.pdf'), editor, editor.state.selection.from);
    for (let turn = 0; turn < 50 && daemon.statusListenerCount() === 0; turn++) {
      await Promise.resolve();
    }
    expect(daemon.statusListenerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;
    expect(liveFileSources(editor, 'notes/gamma.md')).toEqual(['/notes/gamma.assets/report.pdf']);

    daemon.emit({
      kind: 'settled',
      relPath: 'notes/gamma.assets/report.pdf',
      finalPath: 'notes/gamma.assets/report-1.pdf',
    });
    await vi.waitFor(() =>
      expect(liveFileSources(editor, 'notes/gamma.md')).toEqual([
        '/notes/gamma.assets/report-1.pdf',
      ]),
    );

    expect(errors).toEqual([]);
    expect(
      rederivedFileSources(
        markdownOf(editor),
        'notes/gamma.md',
        ['notes/delta.assets/report-1.pdf', 'notes/gamma.assets/report-1.pdf'],
        'cloud',
      ),
    ).toEqual(['/notes/gamma.assets/report-1.pdf']);
  });
});

describe('a file uploaded to the content root while a same-named file sits in the page folder', () => {
  function serveStoredPath(route: ReloadHost, page: string, stored: string): void {
    window.history.replaceState(
      null,
      '',
      route === 'local' ? `/#/${page}` : `${BRAIN_PATHNAME}#/${page}`,
    );
    if (route === 'local') installTestCloudUploadQueue(undefined, () => false);
    const slash = stored.lastIndexOf('/');
    globalThis.fetch = lifecycleCloud({ folder: slash < 0 ? '' : stored.slice(0, slash) }).fetch;
  }

  async function uploadReopened(
    route: ReloadHost,
    page: string,
    file: File,
    stored: string,
    brainFiles: readonly string[],
  ): Promise<LinkedFile[]> {
    serveStoredPath(route, page, stored);
    const editor = mountUploadEditor(page);
    await uploadAndInsert(file, editor, editor.state.selection.from);
    expect(errors).toEqual([]);
    const markdown = markdownOf(editor);
    editor.destroy();
    return reopenedLinks(markdown, page, brainFiles, route);
  }

  const csv = (name: string) => new File(['a,b\n1,2\n'], name, { type: 'text/csv' });

  test.each([
    { route: 'local', page: 'notes/plan.md', file: () => pdf('report.pdf'), name: 'report.pdf' },
    { route: 'cloud', page: 'notes/plan.md', file: () => pdf('report.pdf'), name: 'report.pdf' },
    { route: 'local', page: 'notes/deep/plan.md', file: () => csv('data.csv'), name: 'data.csv' },
  ] satisfies { route: ReloadHost; page: string; file: () => File; name: string }[])(
    'on the $route route, $name uploaded from $page reopens as a plain link to the root file',
    async ({ route, page, file, name }) => {
      const pageFolder = page.slice(0, page.lastIndexOf('/'));
      expect(
        await uploadReopened(route, page, file(), name, [name, `${pageFolder}/${name}`]),
      ).toEqual([{ as: 'link', file: `/${name}` }]);
    },
  );

  test('on the Desktop daemon route, report.pdf uploaded from notes/plan reopens as a plain link to the root file', async () => {
    const desktopHost = mountDesktopCloudHost();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    desktopHost.answer({ ok: true, path: 'report.pdf', deduped: false });
    const editor = mountUploadEditor('notes/plan.md');
    onTestFinished(() => editor.destroy());

    const done = uploadAndInsert(pdf('report.pdf'), editor, editor.state.selection.from);
    for (let turn = 0; turn < 50 && desktopHost.statusListenerCount() === 0; turn++) {
      await Promise.resolve();
    }
    expect(desktopHost.statusListenerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;

    expect(errors).toEqual([]);
    const markdown = markdownOf(editor);
    editor.destroy();
    expect(
      reopenedLinks(markdown, 'notes/plan.md', ['report.pdf', 'notes/report.pdf'], 'cloud'),
    ).toEqual([{ as: 'link', file: '/report.pdf' }]);
  });

  test.each([{ route: 'local' }, { route: 'cloud' }] satisfies { route: ReloadHost }[])(
    'on the $route route, a root-level page still saves a file card for its root upload',
    async ({ route }) => {
      expect(
        await uploadReopened(route, 'plan.md', pdf('report.pdf'), 'report.pdf', [
          'report.pdf',
          'notes/report.pdf',
        ]),
      ).toEqual([{ as: 'card', file: '/report.pdf' }]);
    },
  );

  test.each([{ route: 'local' }, { route: 'cloud' }] satisfies { route: ReloadHost }[])(
    'on the $route route, an upload that lands inside a folder still saves a file card',
    async ({ route }) => {
      expect(
        await uploadReopened(
          route,
          'notes/plan.md',
          pdf('report.pdf'),
          'notes/plan.assets/report.pdf',
          ['report.pdf', 'notes/plan.assets/report.pdf'],
        ),
      ).toEqual([{ as: 'card', file: '/notes/plan.assets/report.pdf' }]);
    },
  );

  test.each([
    {
      route: 'local',
      file: () => new File([assetBytes('png')], 'report.png', { type: 'image/png' }),
      name: 'report.png',
      as: 'img',
    },
    {
      route: 'cloud',
      file: () => new File([assetBytes('png')], 'report.png', { type: 'image/png' }),
      name: 'report.png',
      as: 'img',
    },
    {
      route: 'cloud',
      file: () => new File([assetBytes('mp4')], 'report.mp4', { type: 'video/mp4' }),
      name: 'report.mp4',
      as: 'video',
    },
    {
      route: 'local',
      file: () =>
        new File([new Uint8Array([0x49, 0x44, 0x33, 0x04])], 'report.mp3', { type: 'audio/mpeg' }),
      name: 'report.mp3',
      as: 'audio',
    },
  ] satisfies { route: ReloadHost; file: () => File; name: string; as: string }[])(
    'on the $route route, $name uploaded to the content root from notes/plan still embeds the root media',
    async ({ route, file, name, as }) => {
      expect(
        await uploadReopened(route, 'notes/plan.md', file(), name, [name, `notes/${name}`]),
      ).toEqual([{ as, file: `/${name}` }]);
    },
  );
});
