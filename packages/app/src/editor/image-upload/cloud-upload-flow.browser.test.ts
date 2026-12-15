import { MarkdownManager } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_UPLOAD_LIMITS, type UploadFetch } from '@inkeep/openknowledge-core/uploads';
import { type Attributes, type Tracer, trace } from '@opentelemetry/api';
import { Editor, Extension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { subscribeAssetUploadStatuses } from '@/lib/asset-upload-status';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import {
  DESKTOP_CLOUD_BRAIN_URL,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import {
  assetBytes,
  completedUploadAnswer,
  createdUploadAnswer,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
  localUploadIds,
  TEST_UPLOADS,
  testUploadClient,
  testUploadId,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadQueue,
  createCloudUploadQueue,
  installCloudUploadUnloadHandlers,
} from './cloud-upload-queue.ts';
import { buildMediaJsxNodeData, uploadAndInsert, uploadDecorationPlugin } from './index.ts';
import {
  expectRefusalShown,
  refusalResponse,
  UPLOAD_REFUSAL_CASES,
  type UploadRefusalCase,
} from './upload-refusal-cases.test-helper.ts';

const errors: string[] = [];
const errorToasts: { title: string; description: string | undefined }[] = [];
const warnings: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone, description }: Notice) => {
        if (tone === 'error') {
          const message = renderedMessageText(title);
          errors.push(message);
          errorToasts.push({
            title: message,
            description: description === undefined ? undefined : renderedMessageText(description),
          });
        }
        if (tone === 'warning') warnings.push(renderedMessageText(title));
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const GATE_BYTES = assetBytes('png');

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

interface Stall {
  readonly promise: Promise<void>;
  release(): void;
}

function stall(): Stall {
  const { promise, resolve: release } = Promise.withResolvers<void>();
  return { promise, release };
}

interface Cloud {
  readonly fetch: UploadFetch;
  readonly log: string[];
  readonly keepalive: boolean[];
}

function cloudWithStalledPart(onPart: () => void, part: Stall): Cloud {
  const cloud: Cloud = {
    log: [],
    keepalive: [],
    fetch: async (input, init) => {
      const url = new URL(localUploadIds(input), 'https://project.test');
      cloud.log.push(localUploadIds(uploadRoute(input, init)));
      if (init.method === 'POST' && url.pathname === TEST_UPLOADS) {
        const { target, size } = JSON.parse(String(init.body)) as {
          target: { name: string };
          size: number;
        };
        return Response.json(
          createdUploadAnswer(testUploadId('u1'), {
            path: `docs/${target.name}`,
            name: target.name,
            size,
          }),
          { status: 201 },
        );
      }
      if (init.method === 'PUT') {
        onPart();
        await part.promise;
        const bytes = new Uint8Array(init.body as Uint8Array);
        return Response.json({ partNumber: 1, size: bytes.byteLength });
      }
      if (init.method === 'POST' && url.pathname.endsWith('/complete')) {
        return Response.json(
          completedUploadAnswer(testUploadId('u1'), {
            path: 'docs/gate.png',
            name: 'gate.png',
            size: GATE_BYTES.byteLength,
            etag: '"sha256-x"',
            digest: {
              kind: 'sha256',
              value: new Uint8Array(await crypto.subtle.digest('SHA-256', GATE_BYTES)).toHex(),
            },
          }),
        );
      }
      if (init.method === 'POST' && url.pathname.endsWith('/end')) {
        cloud.keepalive.push(init.keepalive === true);
        return Response.json({ uploadId: 'u1', status: 'incomplete' });
      }
      if (init.method === 'DELETE' && url.pathname === `${TEST_UPLOADS}/u1`) {
        cloud.keepalive.push(init.keepalive === true);
        return Response.json({ uploadId: 'u1', status: 'uploading' });
      }
      return new Response('unexpected', { status: 500 });
    },
  };
  return cloud;
}

function queueOver(cloud: Cloud): CloudUploadQueue {
  return createCloudUploadQueue({
    client: testUploadClient(cloud.fetch),
    sleep: async () => undefined,
  });
}

function mountEditor(): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, uploadDecoration],
    content: '<p>body</p>',
  });
  setEditorDocName(editor, 'docs/note.md');
  return editor;
}

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function markdownOf(editor: Editor): string {
  return mdManager.serialize(editor.getJSON());
}

function imageSources(editor: Editor): string[] {
  const sources: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent') return true;
    const props = node.attrs.props as Record<string, unknown>;
    if (typeof props.src === 'string') sources.push(props.src);
    return true;
  });
  return sources;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  errors.length = 0;
  errorToasts.length = 0;
  warnings.length = 0;
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  setBrowserBrainEntryAccess(null);
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', '/');
});

test('the link is in the document before part 1 is sent, and the finished upload keeps it', async () => {
  const part = stall();
  const editor = mountEditor();
  const seenAtPart: string[][] = [];
  const cloud = cloudWithStalledPart(() => seenAtPart.push(imageSources(editor)), part);
  __resetCloudUploadQueueForTests(queueOver(cloud));

  const done = uploadAndInsert(
    new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
    editor,
    editor.state.selection.from,
  );
  await vi.waitFor(() => expect(seenAtPart).toHaveLength(1));
  expect(seenAtPart[0]).toEqual(['/docs/gate.png']);

  part.release();
  await done;
  expect(imageSources(editor)).toEqual(['/docs/gate.png']);
  expect(cloud.log).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `POST ${TEST_UPLOADS}/u1/complete`,
  ]);
  expect(errors).toEqual([]);
  editor.destroy();
});

function refusingCloud(refusal: UploadRefusalCase): Cloud {
  const created = cloudWithStalledPart(() => undefined, {
    promise: Promise.resolve(),
    release() {},
  });
  const cloud: Cloud = {
    log: created.log,
    keepalive: created.keepalive,
    fetch: async (input, init) => {
      const url = new URL(input, 'https://project.test');
      const isCreate = init.method === 'POST' && url.pathname === TEST_UPLOADS;
      if (
        (refusal.answersAt === 'create' && isCreate) ||
        (refusal.answersAt === 'part' && init.method === 'PUT')
      ) {
        cloud.log.push(`${init.method} ${url.pathname}`);
        return refusalResponse(refusal);
      }
      return created.fetch(input, init);
    },
  };
  return cloud;
}

test.each(UPLOAD_REFUSAL_CASES.map((refusal) => [refusal.name, refusal] as const))(
  'an editor drop the cloud refuses for %s names the file, the limit only when one applies and a next step',
  async (_name, refusal) => {
    const editor = mountEditor();
    const cloud = refusingCloud(refusal);
    __resetCloudUploadQueueForTests(queueOver(cloud));

    await uploadAndInsert(
      new File([GATE_BYTES], refusal.fileName, { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(cloud.log[0]).toBe(`POST ${TEST_UPLOADS}`);
    expect(errorToasts).toHaveLength(1);
    const [shown] = errorToasts;
    if (shown === undefined) throw new Error('expected one error toast');
    expectRefusalShown(refusal, shown);
    editor.destroy();
  },
);

test('cancel removes the uploader’s own link and discards the upload', async () => {
  const part = stall();
  const editor = mountEditor();
  let partStarted = false;
  const cloud = cloudWithStalledPart(() => {
    partStarted = true;
  }, part);
  const queue = queueOver(cloud);
  __resetCloudUploadQueueForTests(queue);

  const done = uploadAndInsert(
    new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
    editor,
    editor.state.selection.from,
  );
  await vi.waitFor(() => expect(queue.jobForPath('docs/gate.png')).toBeDefined());
  await vi.waitFor(() => expect(partStarted).toBe(true));
  expect(imageSources(editor)).toEqual(['/docs/gate.png']);

  const job = queue.jobForPath('docs/gate.png');
  if (job === undefined) throw new Error('expected an uploading job');
  queue.cancel(job.id);
  part.release();
  await done;
  await tick();

  expect(imageSources(editor)).toEqual([]);
  expect(cloud.log).toEqual([
    `POST ${TEST_UPLOADS}`,
    `PUT ${TEST_UPLOADS}/u1/parts/1`,
    `DELETE ${TEST_UPLOADS}/u1`,
  ]);
  expect(errors).toEqual([]);
  editor.destroy();
});

const SECRET_REFUSAL = {
  type: 'urn:openknowledge:error:asset-name-refused',
  title: 'The file name cannot be used in the destination folder.',
  nameReason: 'secret_path',
} as const;

function secretRefusalAt(stage: 'part' | 'complete'): Response {
  if (stage === 'part')
    return new Response(JSON.stringify({ ...SECRET_REFUSAL, status: 409 }), {
      status: 409,
      headers: { 'content-type': 'application/problem+json' },
    });
  return Response.json(
    {
      defined: true,
      code: 'ASSET_NAME_REFUSED',
      message: SECRET_REFUSAL.title,
      data: { nameReason: SECRET_REFUSAL.nameReason },
    },
    { status: 409 },
  );
}

test.each(['part', 'complete'] as const)(
  'a drop the cloud refuses at %s after its link is in the page leaves no link, keeps the edits made meanwhile, and undo does not bring the link back',
  async (stage) => {
    const ydoc = new Y.Doc();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: [
        ...sharedExtensions,
        Collaboration.configure({ document: ydoc }),
        uploadDecoration,
      ],
    });
    setEditorDocName(editor, 'docs/note.md');
    editor.commands.setContent('<p>Body text before drops.</p>');
    const answer = stall();
    const linked = stall();
    const created = cloudWithStalledPart(() => undefined, {
      promise: Promise.resolve(),
      release() {},
    });
    const cloud: Cloud = {
      log: created.log,
      keepalive: created.keepalive,
      fetch: async (input, init) => {
        const url = new URL(input, 'https://project.test');
        const isPart = init.method === 'PUT';
        const isComplete = init.method === 'POST' && url.pathname.endsWith('/complete');
        if (isPart) {
          linked.release();
          await answer.promise;
        }
        if ((stage === 'part' && isPart) || (stage === 'complete' && isComplete)) {
          cloud.log.push(uploadRoute(input, init));
          return secretRefusalAt(stage);
        }
        return created.fetch(input, init);
      },
    };
    __resetCloudUploadQueueForTests(queueOver(cloud));

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'notes.key', { type: 'application/octet-stream' }),
      editor,
      1,
    );
    await linked.promise;
    await vi.waitFor(() => expect(markdownOf(editor)).toContain('notes.key'));
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' Typed while uploading.');
    answer.release();
    await done;

    expect(markdownOf(editor)).not.toContain('notes.key');
    expect(markdownOf(editor)).toContain('Body text before drops. Typed while uploading.');
    expect(errorToasts).toEqual([
      {
        title: 'notes.key looks like a credentials file, so it was not uploaded.',
        description:
          'Credentials stay on your computer. If this file holds none, rename it and add it again.',
      },
    ]);

    editor.commands.undo();
    expect(markdownOf(editor)).not.toContain('notes.key');
    editor.destroy();
    ydoc.destroy();
  },
);

test('leaving the page warns only while an upload is pending, and pagehide ends it with keepalive', async () => {
  const part = stall();
  const cloud = cloudWithStalledPart(() => undefined, part);
  const queue = queueOver(cloud);
  const uninstall = installCloudUploadUnloadHandlers(() => queue);

  const idle = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(idle);
  expect(idle.defaultPrevented).toBe(false);

  const handle = queue.enqueue(new File([GATE_BYTES], 'gate.png'), {
    parentDocName: 'docs/note.md',
  });
  await vi.waitFor(() => expect(queue.jobForPath('docs/gate.png')).toBeDefined());

  const busy = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(busy);
  expect(busy.defaultPrevented).toBe(true);

  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  await tick();
  expect(
    cloud.log.filter((route) => route.endsWith('/end') || route.startsWith('DELETE ')),
  ).toEqual([]);

  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  part.release();
  expect(await handle.settled).toEqual({ kind: 'ended' });
  await tick();
  expect(cloud.log.filter((route) => route.includes('/end'))).toEqual([
    `POST ${TEST_UPLOADS}/u1/end`,
  ]);
  expect(cloud.keepalive).toEqual([true]);
  uninstall();
});

describe('a Web tab that went offline', () => {
  interface OfflineTab {
    readonly queue: CloudUploadQueue;
    readonly routes: string[];
    goOnline(): void;
  }

  function offlineTab(): OfflineTab {
    const cloud = lifecycleCloud({ folder: 'docs' });
    const offline = installOfflineCloudUploadQueue(cloud.fetch);
    return { queue: offline.queue, routes: cloud.routes, goOnline: offline.goOnline };
  }

  function waitingSkeletons(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>('[data-upload-widget="waiting"]')];
  }

  test('a drop shows Waiting to upload in place, sends no create and inserts nothing, then is inserted once the tab is back online', async () => {
    const tab = offlineTab();
    const editor = mountEditor();
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(waitingSkeletons()).toHaveLength(1));
    const [skeleton] = waitingSkeletons();
    expect(skeleton?.textContent).toBe('Waiting to upload');
    const status = page.getByRole('status', { name: 'Waiting to upload', exact: true });
    expect(status.element()).toBe(skeleton);
    expect(status.getByRole('button').query()).toBeNull();
    expect(imageSources(editor)).toEqual([]);
    expect(tab.routes).toEqual([]);

    tab.goOnline();
    await done;
    expect(imageSources(editor)).toEqual(['/docs/gate.png']);
    expect(waitingSkeletons()).toEqual([]);
    expect(tab.routes).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    editor.destroy();
  });

  test('closing the tab while a drop waits for the connection is warned', async () => {
    const tab = offlineTab();
    const uninstall = installCloudUploadUnloadHandlers(() => tab.queue);
    const editor = mountEditor();
    void uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(waitingSkeletons()).toHaveLength(1));

    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);
    uninstall();
    editor.destroy();
  });

  test('leaving the page before the upload is created cancels it with a notice, and nothing is sent once the tab is back online', async () => {
    const tab = offlineTab();
    const editor = mountEditor();
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(waitingSkeletons()).toHaveLength(1));

    editor.destroy();
    await done;
    expect(warnings).toEqual(['Upload of gate.png was cancelled because you left the page.']);
    expect(tab.queue.hasPending()).toBe(false);

    tab.goOnline();
    await tick();
    expect(tab.routes).toEqual([]);
  });

  test('leaving the page once the link is in the document lets the upload finish without a notice', async () => {
    const part = stall();
    const editor = mountEditor();
    const cloud = cloudWithStalledPart(() => undefined, part);
    const queue = queueOver(cloud);
    __resetCloudUploadQueueForTests(queue);
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(imageSources(editor)).toEqual(['/docs/gate.png']));

    editor.destroy();
    part.release();
    await done;
    expect(warnings).toEqual([]);
    expect(cloud.log).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
  });
});

describe('a Desktop cloud window', () => {
  let host: DesktopCloudHost;
  let rendererFetches: string[];
  let linkInserts: (Attributes | undefined)[];

  beforeEach(() => {
    rendererFetches = [];
    linkInserts = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      rendererFetches.push(String(input));
      return new Response('unexpected', { status: 500 });
    });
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function writesThenCreates(written: string, reservedPath: string, deduped = false): void {
    host.answer(() => {
      setTimeout(() =>
        host.emit({
          kind: 'created',
          root: 'folder',
          relPath: written,
          reservedPath,
          uploadId: 'u1',
          deduped,
        }),
      );
      return { ok: true, path: written, deduped: false };
    });
  }

  async function untilWaitingForCreated(): Promise<void> {
    for (let turn = 0; turn < 50 && host.statusListenerCount() === 0; turn++) {
      await Promise.resolve();
    }
    expect(host.statusListenerCount()).toBe(1);
  }

  function fileEmbeds(editor: Editor): Record<string, unknown>[] {
    const embeds: Record<string, unknown>[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'WikiEmbedFile')
        embeds.push(node.attrs.props as Record<string, unknown>);
      return true;
    });
    return embeds;
  }

  test('with a bound folder hands a drop to the Desktop write call and links the reserved path the daemon’s create answers', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/image.png', 'docs/pasted-20261005-120000.png');
    const editor = mountEditor();
    const file = new File([GATE_BYTES], 'image.png', { type: 'image/png' });

    await uploadAndInsert(file, editor, editor.state.selection.from);

    expect(host.writes).toEqual([
      {
        file,
        target: {
          projectUrl: DESKTOP_CLOUD_BRAIN_URL,
          parentDocName: 'docs/note.md',
          linksPage: true,
          linkedAssetPaths: [],
          uploadLimits: CLOUD_UPLOAD_LIMITS,
        },
      },
    ]);
    expect(imageSources(editor)).toEqual(['/docs/pasted-20261005-120000.png']);
    expect(markdownOf(editor)).toContain('/docs/pasted-20261005-120000.png');
    expect(markdownOf(editor)).not.toContain('image.png');
    expect(document.querySelectorAll('[data-upload-widget="loading"]')).toHaveLength(0);
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'reserved' }]);
    expect(rendererFetches).toEqual([]);
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test('tells the Desktop write call which files the page already links, so a different file never lands under one of their names', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/diagram-1.png', 'docs/diagram-1.png');
    const editor = mountEditor();
    editor.commands.setContent(
      mdManager.parse('![](diagram.png)\n\nSee [the cover](/covers/top.png)\n'),
    );

    await uploadAndInsert(
      new File([GATE_BYTES], 'diagram.png', { type: 'image/png' }),
      editor,
      editor.state.doc.content.size,
    );

    expect(host.writes.map((write) => write.target.linkedAssetPaths)).toEqual([
      ['docs/diagram.png', 'covers/top.png'],
    ]);
    expect(imageSources(editor)).toEqual(['diagram.png', '/docs/diagram-1.png']);
    editor.destroy();
  });

  test('keeps the uploading placeholder until the daemon’s create answers', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/gate.png', deduped: false });
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS - 1);

    expect(imageSources(editor)).toEqual([]);
    expect(document.querySelectorAll('[data-upload-widget="loading"]')).toHaveLength(1);
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/gate.png',
      reservedPath: 'docs/gate.png',
      uploadId: 'u1',
      deduped: false,
    });
    await done;
    expect(imageSources(editor)).toEqual(['/docs/gate.png']);
    expect(document.querySelectorAll('[data-upload-widget="loading"]')).toHaveLength(0);
    editor.destroy();
  });

  test('links the local path once the wait runs out, then moves only its own link to the reserved path', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/shot.png', deduped: false });
    const editor = mountEditor();
    editor.commands.insertContentAt(
      editor.state.doc.content.size,
      buildMediaJsxNodeData('jsx-img', '/docs/shot.png'),
    );

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      1,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;

    expect(imageSources(editor)).toEqual(['/docs/shot.png', '/docs/shot.png']);
    expect(document.querySelectorAll('[data-upload-widget="loading"]')).toHaveLength(0);
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'local' }]);
    const dropped = editor.state.doc.firstChild;
    expect(dropped?.type.name).toBe('jsxComponent');
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(0, null, {
        ...dropped?.attrs,
        sourceRaw: '<img src="/docs/shot.png" />',
        sourceDirty: false,
      }),
    );
    expect(markdownOf(editor)).toContain('<img src="/docs/shot.png" />');

    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/shot.png',
      reservedPath: 'docs/shot-1.png',
      uploadId: 'u1',
      deduped: false,
    });

    await vi.waitFor(() =>
      expect(imageSources(editor)).toEqual(['/docs/shot-1.png', '/docs/shot.png']),
    );
    const markdown = markdownOf(editor);
    expect(markdown).toContain('/docs/shot-1.png');
    expect(markdown.match(/\/docs\/shot\.png/g)).toHaveLength(1);
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test.each([
    ['waits for the connection', { kind: 'waiting-for-connection' }],
    ['holds the file', { kind: 'held', reason: 'unsupported-file' }],
  ] as const)(
    'a staged drop is in the page at its local path as soon as the daemon %s, with no create wait, and follows the create that comes later',
    async (_daemon, status) => {
      host = installDesktopCloudHost({ bound: false });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      host.answer({ ok: true, path: 'docs/image.png', deduped: false });
      const editor = mountEditor();

      const done = uploadAndInsert(
        new File([GATE_BYTES], 'image.png', { type: 'image/png' }),
        editor,
        editor.state.selection.from,
      );
      await untilWaitingForCreated();
      expect(imageSources(editor)).toEqual([]);
      host.emit({ kind: 'status', relPath: 'docs/image.png', root: 'staging', status });
      await vi.advanceTimersByTimeAsync(1);

      expect(imageSources(editor)).toEqual(['/docs/image.png']);
      expect(markdownOf(editor)).toContain('/docs/image.png');
      expect(document.querySelectorAll('[data-upload-widget="loading"]')).toHaveLength(0);
      await done;
      expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'local' }]);

      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/image.png',
        reservedPath: 'docs/pasted-20261005-120000.png',
        uploadId: 'u1',
        deduped: false,
      });
      await vi.waitFor(() =>
        expect(imageSources(editor)).toEqual(['/docs/pasted-20261005-120000.png']),
      );
      expect(errors).toEqual([]);
      editor.destroy();
    },
  );

  test('a staged drop whose waiting status reached the window before the write call answered is in the page at once', async () => {
    host = installDesktopCloudHost({ bound: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unsubscribe = subscribeAssetUploadStatuses(() => undefined);
    host.answer(() => {
      host.emit({
        kind: 'status',
        relPath: 'docs/image.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      });
      return { ok: true, path: 'docs/image.png', deduped: false };
    });
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'image.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(imageSources(editor)).toEqual(['/docs/image.png']);
    await done;
    unsubscribe();
    editor.destroy();
  });

  test('a window that already knows it is offline puts a staged drop in the page at once, before the daemon reports anything', async () => {
    host = installDesktopCloudHost({ bound: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    host.answer({ ok: true, path: 'docs/image.png', deduped: false });
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'image.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(imageSources(editor)).toEqual(['/docs/image.png']);
    await done;
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'local' }]);
    editor.destroy();
  });

  test.each([
    ['is still settling', { kind: 'settling' }],
    ['is retrying', { kind: 'retrying' }],
  ] as const)(
    'an online drop whose daemon %s keeps waiting for the create and links the reserved path',
    async (_daemon, status) => {
      host = installDesktopCloudHost({ bound: false });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      host.answer({ ok: true, path: 'docs/image.png', deduped: false });
      const editor = mountEditor();

      const done = uploadAndInsert(
        new File([GATE_BYTES], 'image.png', { type: 'image/png' }),
        editor,
        editor.state.selection.from,
      );
      await untilWaitingForCreated();
      host.emit({ kind: 'status', relPath: 'docs/image.png', root: 'staging', status });
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS - 1);
      expect(imageSources(editor)).toEqual([]);

      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/image.png',
        reservedPath: 'docs/pasted-20261005-120000.png',
        uploadId: 'u1',
        deduped: false,
      });
      await done;
      expect(imageSources(editor)).toEqual(['/docs/pasted-20261005-120000.png']);
      expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'reserved' }]);
      editor.destroy();
    },
  );

  test('moves its own linked PDF, name included, when the reserved path arrives after the wait', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/report.pdf', deduped: false });
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;
    expect(fileEmbeds(editor)).toMatchObject([
      { src: '/docs/report.pdf', target: 'docs/report.pdf' },
    ]);

    host.emit({ kind: 'settled', relPath: 'docs/report.pdf', finalPath: 'docs/report-1.pdf' });

    await vi.waitFor(() =>
      expect(fileEmbeds(editor)).toMatchObject([
        { src: '/docs/report-1.pdf', target: 'docs/report-1.pdf' },
      ]),
    );
    editor.destroy();
  });

  test('a dropped link the user already deleted is not recreated, and another link to that file stays', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/shot.png', deduped: false });
    const editor = mountEditor();
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      1,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;
    const dropped = editor.state.doc.firstChild;
    expect(dropped?.type.name).toBe('jsxComponent');
    editor.commands.deleteRange({ from: 0, to: dropped?.nodeSize ?? 0 });
    editor.commands.insertContentAt(
      editor.state.doc.content.size,
      buildMediaJsxNodeData('jsx-img', '/docs/shot.png'),
    );
    expect(imageSources(editor)).toEqual(['/docs/shot.png']);

    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: 'docs/shot.png',
      reservedPath: 'docs/shot-1.png',
      uploadId: 'u1',
      deduped: false,
    });
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();

    expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test('owns its page link fix from the write until the upload settles, then hands it back to the daemon', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/shot.png', 'docs/shot-1.png');
    const editor = mountEditor();

    await uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    expect(host.leases).toEqual(['take docs/shot.png docs/note.md']);

    host.emit({ kind: 'settled', relPath: 'docs/shot.png', finalPath: 'docs/shot-1.png' });

    await vi.waitFor(() =>
      expect(host.leases).toEqual([
        'take docs/shot.png docs/note.md',
        'release docs/shot.png docs/note.md',
      ]),
    );
    expect(imageSources(editor)).toEqual(['/docs/shot-1.png']);
    editor.destroy();
  });

  test.each([
    ['the page is closed while it follows the upload', 'after-insert'],
    ['the page is closed during the wait', 'during-wait'],
  ] as const)('hands the link fix back to the daemon when %s', async (_label, closeAt) => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/shot.png', deduped: false });
    const editor = mountEditor();
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    expect(host.leases).toEqual(['take docs/shot.png docs/note.md']);
    if (closeAt === 'after-insert') {
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
      await done;
      expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    }

    editor.destroy();
    await done;

    await vi.waitFor(() =>
      expect(host.leases).toEqual([
        'take docs/shot.png docs/note.md',
        'release docs/shot.png docs/note.md',
      ]),
    );
  });

  test('a link the cloud deduped at create is not followed, so the window gives the fix straight back', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/shot.png', 'docs/existing.png', true);
    const editor = mountEditor();

    await uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(imageSources(editor)).toEqual(['/docs/existing.png']);
    expect(host.leases).toEqual([
      'take docs/shot.png docs/note.md',
      'release docs/shot.png docs/note.md',
    ]);
    editor.destroy();
  });

  test('links a file the folder already holds at once, without waiting', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/gate.png', deduped: true });
    const editor = mountEditor();

    await uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(imageSources(editor)).toEqual(['/docs/gate.png']);
    expect(host.statusListenerCount()).toBe(0);
    expect(host.leases).toEqual([]);
    expect(linkInserts).toEqual([{ 'ok.cloud.asset_link.target': 'existing' }]);
    editor.destroy();
  });

  test('a page closed while waiting stops waiting and inserts nothing', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/gate.png', deduped: false });
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    editor.destroy();
    await done;

    expect(linkInserts).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('Remove on a failed drop deletes the local file and the uploader’s own link, not an earlier link to that file', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/shot.png', deduped: false });
    const editor = mountEditor();
    editor.commands.insertContentAt(0, buildMediaJsxNodeData('jsx-img', '/docs/shot.png'));
    expect(editor.state.doc.firstChild?.type.name).toBe('jsxComponent');

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.doc.content.size,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;
    expect(imageSources(editor)).toEqual(['/docs/shot.png', '/docs/shot.png']);
    expect(editor.state.doc.lastChild?.type.name).toBe('jsxComponent');
    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: 'docs/shot.png',
      status: { kind: 'held', reason: 'name-refused' },
    });

    await removeDaemonUpload('docs/shot.png');

    expect(host.removes).toEqual(['docs/shot.png']);
    expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    expect(editor.state.doc.firstChild?.type.name).toBe('jsxComponent');
    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test('Remove on a drop linked at its reserved path deletes that link, not an earlier one', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/shot.png', 'docs/shot.png');
    const editor = mountEditor();
    editor.commands.insertContentAt(0, buildMediaJsxNodeData('jsx-img', '/docs/shot.png'));
    await uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.doc.content.size,
    );
    expect(imageSources(editor)).toEqual(['/docs/shot.png', '/docs/shot.png']);
    expect(editor.state.doc.lastChild?.type.name).toBe('jsxComponent');
    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: 'docs/shot.png',
      status: { kind: 'held', reason: 'unsupported-file' },
    });

    await removeDaemonUpload('docs/shot.png');

    expect(host.removes).toEqual(['docs/shot.png']);
    expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    expect(editor.state.doc.firstChild?.type.name).toBe('jsxComponent');
    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
    editor.destroy();
  });

  test('Remove on a file already gone from the folder still deletes the uploader’s link', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/shot.png', 'docs/shot.png');
    host.answerRemove({ ok: false, reason: 'not-found' });
    const editor = mountEditor();
    await uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    await removeDaemonUpload('docs/shot.png');

    expect(imageSources(editor)).toEqual([]);
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test('a settled drop is no longer the uploader’s to remove from the page', async () => {
    host = installDesktopCloudHost({ bound: true });
    writesThenCreates('docs/shot.png', 'docs/shot.png');
    const editor = mountEditor();
    await uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    host.emit({ kind: 'settled', relPath: 'docs/shot.png', finalPath: 'docs/shot.png' });
    await tick();

    await removeDaemonUpload('docs/shot.png');

    expect(host.removes).toEqual(['docs/shot.png']);
    expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    editor.destroy();
  });

  test('a drop that settles before the window hears its create is no longer the uploader’s to remove', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/shot.png', deduped: false });
    const editor = mountEditor();
    const done = uploadAndInsert(
      new File([GATE_BYTES], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await done;
    host.emit({ kind: 'settled', relPath: 'docs/shot.png', finalPath: 'docs/shot.png' });
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();

    await removeDaemonUpload('docs/shot.png');

    expect(host.removes).toEqual(['docs/shot.png']);
    expect(imageSources(editor)).toEqual(['/docs/shot.png']);
    editor.destroy();
  });

  test.for([
    [
      'a Windows device name',
      { ok: false, reason: 'name-refused', nameReason: 'reserved-name' },
      'CON.png is a name the operating system reserves.',
    ],
    [
      'bytes no upload type admits',
      { ok: false, reason: 'unsupported-file' },
      "This file type can't be uploaded. Try a different file.",
    ],
    [
      'a file main cannot read',
      { ok: false, reason: 'unreadable' },
      "Couldn't read CON.png. It may have been moved, deleted, or not finished downloading. Try adding it again.",
    ],
  ] as const)(
    'with a bound folder names the file when the write call refuses %s',
    async ([, refusal, copy]) => {
      host = installDesktopCloudHost({ bound: true });
      host.answer(refusal);
      const editor = mountEditor();

      await uploadAndInsert(
        new File([GATE_BYTES], 'CON.png', { type: 'image/png' }),
        editor,
        editor.state.selection.from,
      );

      expect(host.writes).toHaveLength(1);
      expect(imageSources(editor)).toEqual([]);
      expect(rendererFetches).toEqual([]);
      expect(errors).toEqual([copy]);
      editor.destroy();
    },
  );

  test('with a bound folder hands an empty file to the write call without a toast', async () => {
    host = installDesktopCloudHost({ bound: true });
    const editor = mountEditor();
    const file = new File([], 'empty.png', { type: 'image/png' });

    await uploadAndInsert(file, editor, editor.state.selection.from);

    expect(host.writes).toEqual([
      {
        file,
        target: {
          projectUrl: DESKTOP_CLOUD_BRAIN_URL,
          parentDocName: 'docs/note.md',
          linksPage: true,
          linkedAssetPaths: [],
          uploadLimits: CLOUD_UPLOAD_LIMITS,
        },
      },
    ]);
    expect(errors).toEqual([]);
    editor.destroy();
  });

  test('a window that cannot read its folder state still hands the drop to the Desktop write call and never uploads it itself', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.failFolderStateReads(new Error('the folder-state handler is gone'));
    host.answer({ ok: true, path: 'docs/gate.png', deduped: true });
    const part = stall();
    const cloud = cloudWithStalledPart(() => part.release(), part);
    __resetCloudUploadQueueForTests(queueOver(cloud));
    const editor = mountEditor();

    await uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(host.writes).toHaveLength(1);
    expect(cloud.log).toEqual([]);
    expect(rendererFetches).toEqual([]);
    expect(errors).toEqual([]);
    expect(imageSources(editor)).toEqual(['/docs/gate.png']);
    editor.destroy();
  });

  test('without a bound folder hands the drop to the Desktop write call and links it at create, never through the per-tab queue', async () => {
    host = installDesktopCloudHost({ bound: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    host.answer({ ok: true, path: 'docs/gate.png', deduped: false });
    const part = stall();
    const cloud = cloudWithStalledPart(() => part.release(), part);
    __resetCloudUploadQueueForTests(queueOver(cloud));
    const editor = mountEditor();

    const done = uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await untilWaitingForCreated();
    host.emit({
      kind: 'created',
      root: 'staging',
      relPath: 'docs/gate.png',
      reservedPath: 'docs/gate-1.png',
      uploadId: 'u1',
      deduped: false,
    });
    await done;

    expect(host.writes).toHaveLength(1);
    expect(cloud.log).toEqual([]);
    expect(rendererFetches).toEqual([]);
    expect(imageSources(editor)).toEqual(['/docs/gate-1.png']);
    editor.destroy();
  });

  test('without a bound folder a write call refused because the account is signed out shows that copy and never falls back to the per-tab queue', async () => {
    host = installDesktopCloudHost({ bound: false });
    host.answer({ ok: false, reason: 'staging-unavailable' });
    const part = stall();
    const cloud = cloudWithStalledPart(() => part.release(), part);
    __resetCloudUploadQueueForTests(queueOver(cloud));
    const editor = mountEditor();

    await uploadAndInsert(
      new File([GATE_BYTES], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(host.writes).toHaveLength(1);
    expect(cloud.log).toEqual([]);
    expect(errors).toEqual(["You're signed out of this brain. Sign in again to reconnect."]);
    expect(imageSources(editor)).toEqual([]);
    editor.destroy();
  });
});
