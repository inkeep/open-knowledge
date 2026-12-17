import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import {
  fileToImageAttachment,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '@/lib/acp/image-attachment';
import { stubImageCanvas } from '@/lib/acp/image-canvas.test-helper';
import {
  DROP_TEST_PNG_BASE64,
  makeImageFile,
  STAGED_DRAFT_ID,
  stagedPathOf,
  stagingBridge,
} from './composer-drop.test-helper';
import { useComposerAttachments } from './use-composer-attachments';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.okDesktop;
});

test('Desktop stages a dropped image from its path and shows a shrunk image thumbnail in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const canvas = new OffscreenCanvas(2400, 1800);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Missing native canvas');
  const pixels = context.createImageData(canvas.width, canvas.height);
  let seed = 9377;
  for (let offset = 0; offset < pixels.data.length; offset += 4) {
    seed = Math.imul(seed, 1664525) + 1013904223;
    pixels.data[offset] = seed >>> 24;
    pixels.data[offset + 1] = seed >>> 16;
    pixels.data[offset + 2] = seed >>> 8;
    pixels.data[offset + 3] = 255;
  }
  context.putImageData(pixels, 0, 0);
  const original = await canvas.convertToBlob({ type: 'image/png' });
  expect(original.size).toBeGreaterThan(MAX_IMAGE_BYTES);
  const file = new File([original], 'original.png', { type: 'image/png' });
  const requests: ChatAttachmentRequest[] = [];
  window.okDesktop = {
    getPathForFile: () => '/Users/qa/Downloads/original.png',
    config: { cloudProject: null },
    chatAttachments: stagingBridge(requests),
  } as unknown as OkDesktopBridge;
  const { result } = renderHook(
    () =>
      useComposerAttachments({
        absPathOf: window.okDesktop?.getPathForFile,
        onError: (message) => {
          throw new Error(message);
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );
  await act(() => result.current.ingestFiles([file]));
  const part = result.current.pendingAttachments[0];
  if (part?.kind !== 'image') throw new Error('No inline image');
  expect(part.path).toBe(stagedPathOf('original.png'));
  expect(part.sizeBytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  expect(requests).toEqual([
    { kind: 'create' },
    { kind: 'stage-path', draftId: STAGED_DRAFT_ID, path: '/Users/qa/Downloads/original.png' },
  ]);
  const view = render(
    <I18nProvider i18n={i18n}>
      <PendingImageStrip
        testIdPrefix="check"
        images={result.current.pendingAttachments}
        uploads={[]}
        onRemove={() => {}}
      />
    </I18nProvider>,
  );
  const thumbnail = view.getByAltText('original.png');
  if (!(thumbnail instanceof HTMLImageElement)) throw new Error('Missing image thumbnail');
  await waitFor(() => expect(thumbnail.naturalWidth).toBeGreaterThan(0));
  expect(thumbnail.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(thumbnail.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(view.getByRole('button', { name: 'Remove original.png' })).toBeDefined();
});

test('Chromium keeps refusal reasons visible after sending ready files and permits removal', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  window.okDesktop = {
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: async ({ path }: { path: string }) =>
        path === 'gone.pdf' ? 'missing' : 'exists',
    },
  } as unknown as OkDesktopBridge;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18nProvider i18n={i18n}>{children}</I18nProvider>
  );
  const { result } = renderHook(
    () =>
      useComposerAttachments({ absPathOf: window.okDesktop?.getPathForFile, onError: () => {} }),
    { wrapper },
  );
  await act(() =>
    result.current.ingestFiles(
      ['gone.pdf', 'ready.pdf'].map((name) => new File(['x'], name, { type: 'application/pdf' })),
    ),
  );
  await act(async () => {
    const sent = await result.current.prepareToSend();
    expect(sent).toMatchObject([{ path: stagedPathOf('ready.pdf') }]);
    result.current.clearSent();
  });
  function RefusalView() {
    return (
      <PendingImageStrip
        testIdPrefix="refusal"
        images={result.current.pendingAttachments}
        uploads={[]}
        refused={result.current.refusedAttachments}
        onRemove={() => {}}
        onRemoveRefused={result.current.removeRefused}
      />
    );
  }
  const view = render(<RefusalView />, { wrapper });
  const chip = view.getByRole('alert');
  expect(chip.textContent).toContain('gone.pdf');
  expect(chip.textContent).toContain('Attach it again');
  expect(chip.getBoundingClientRect().height).toBeGreaterThan(0);
  await act(() => view.getByRole('button', { name: 'Remove gone.pdf' }).click());
  view.rerender(<RefusalView />);
  expect(view.queryByRole('alert')).toBeNull();
});

test('Desktop prepares the inline screenshot while its original is still staging', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const canvas = new OffscreenCanvas(2400, 1800);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Missing native canvas');
  const pixels = context.createImageData(canvas.width, canvas.height);
  let seed = 9377;
  for (let offset = 0; offset < pixels.data.length; offset += 4) {
    seed = Math.imul(seed, 1664525) + 1013904223;
    pixels.data[offset] = seed >>> 24;
    pixels.data[offset + 1] = seed >>> 16;
    pixels.data[offset + 2] = seed >>> 8;
    pixels.data[offset + 3] = 255;
  }
  context.putImageData(pixels, 0, 0);
  const original = await canvas.convertToBlob({ type: 'image/png' });
  expect(original.size).toBeGreaterThan(MAX_IMAGE_BYTES);
  const file = new File([original], 'parallel.png', { type: 'image/png' });
  const stageEntered = Promise.withResolvers<void>();
  const releaseStage = Promise.withResolvers<void>();
  const staged: Uint8Array<ArrayBuffer>[] = [];
  const decoded: Blob[] = [];
  const nativeBitmap = globalThis.createImageBitmap;
  vi.spyOn(globalThis, 'createImageBitmap').mockImplementation((...args) => {
    if (args[0] instanceof Blob) decoded.push(args[0]);
    return nativeBitmap(...args);
  });
  window.okDesktop = {
    getPathForFile: () => null,
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) => {
        if (request.kind === 'create')
          return {
            ok: true,
            kind: 'create',
            draftId: '93770000-0000-4000-8000-000000000003',
            directory: '/private/uploads/parallel',
          };
        if (request.kind === 'stage') {
          staged.push(new Uint8Array(request.bytes));
          stageEntered.resolve();
          await releaseStage.promise;
          return {
            ok: true,
            kind: 'stage',
            path: '/private/uploads/parallel/parallel.png',
            sizeBytes: request.bytes.length,
            reused: false,
          };
        }
        return { ok: true, kind: 'discard' };
      },
    },
  } as unknown as OkDesktopBridge;
  const { result } = renderHook(
    () =>
      useComposerAttachments({ absPathOf: window.okDesktop?.getPathForFile, onError: () => {} }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );
  const preparation = result.current.ingestFiles([file]);
  try {
    await act(() => stageEntered.promise);
    expect(staged).toHaveLength(1);
    expect(result.current.pendingUploads).toHaveLength(1);
    expect(result.current.pendingAttachments).toHaveLength(0);
    const control = new File([original], 'control.png', { type: 'image/png' });
    const baseline = await fileToImageAttachment(control);
    if (!baseline.ok || baseline.part.kind !== 'image') throw new Error('Missing control image');
    expect(decoded).toContain(control);
    expect(decoded).toContain(file);
    expect(result.current.pendingUploads).toHaveLength(1);
    expect(result.current.pendingAttachments).toHaveLength(0);
    releaseStage.resolve();
    await act(() => preparation);
    expect(result.current.pendingUploads).toHaveLength(0);
    expect(result.current.pendingAttachments).toHaveLength(1);
    const part = result.current.pendingAttachments[0];
    if (part?.kind !== 'image') throw new Error('Missing inline screenshot');
    expect(part.path).toBe('/private/uploads/parallel/parallel.png');
    expect(part.data).toBe(baseline.part.data);
    expect(part.sizeBytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    const [stagedBytes] = staged;
    if (!stagedBytes) throw new Error('Missing staged original');
    expect(await crypto.subtle.digest('SHA-256', stagedBytes)).toEqual(
      await crypto.subtle.digest('SHA-256', await original.arrayBuffer()),
    );
    const image = new Image();
    image.src = `data:${part.mimeType};base64,${part.data}`;
    await image.decode();
    expect(image.naturalWidth).toBeGreaterThan(0);
  } finally {
    releaseStage.resolve();
    await act(() => preparation);
  }
});

function renderDesktopAttachments(onError: (message: string) => void = () => {}) {
  return renderHook(
    () => useComposerAttachments({ absPathOf: window.okDesktop?.getPathForFile, onError }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );
}

test('Desktop copies a path-backed attachment into a new draft from its path, not its bytes', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const requests: ChatAttachmentRequest[] = [];
  window.okDesktop = {
    getPathForFile: (file: File) => `/Users/qa/Downloads/${file.name}`,
    config: { cloudProject: null },
    chatAttachments: stagingBridge(requests),
  } as unknown as OkDesktopBridge;
  const file = new File([new Uint8Array([0, 255])], 'report.pdf', { type: 'application/pdf' });
  const { result } = renderDesktopAttachments((message) => {
    throw new Error(message);
  });
  await act(() => result.current.ingestFiles([file]));
  expect(result.current.pendingAttachments).toEqual([
    {
      kind: 'path',
      path: stagedPathOf('report.pdf'),
      name: 'report.pdf',
      attachmentKind: 'file',
      sizeBytes: 2,
    },
  ]);
  expect(result.current.takeDraftId()).toBe(STAGED_DRAFT_ID);
  let prepared: Awaited<ReturnType<typeof result.current.prepareSubmission>> = null;
  await act(async () => {
    prepared = await result.current.prepareSubmission();
  });
  expect(prepared).toMatchObject({
    attachments: [{ path: stagedPathOf('report.pdf') }],
    attachmentDraftId: STAGED_DRAFT_ID,
  });
  expect(requests.map((request) => request.kind)).toEqual([
    'create',
    'stage-path',
    'create',
    'stage-path',
  ]);
  expect(
    requests.flatMap((request) => (request.kind === 'stage-path' ? [request.path] : [])),
  ).toEqual(['/Users/qa/Downloads/report.pdf', '/Users/qa/Downloads/report.pdf']);
});

test("Desktop stages a reopened thread's attachment into the draft folder that thread was granted", async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const requests: ChatAttachmentRequest[] = [];
  window.okDesktop = {
    getPathForFile: (file: File) => `/Users/qa/Downloads/${file.name}`,
    config: { cloudProject: null },
    chatAttachments: stagingBridge(requests),
  } as unknown as OkDesktopBridge;
  const { result } = renderHook(
    () =>
      useComposerAttachments({
        absPathOf: window.okDesktop?.getPathForFile,
        threadId: 'thread-reopened',
        threadDraftId: STAGED_DRAFT_ID,
        onError: (message) => {
          throw new Error(message);
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );

  await act(() =>
    result.current.ingestFiles([
      new File([new Uint8Array([1])], 'notes.pdf', { type: 'application/pdf' }),
    ]),
  );

  expect(requests).toEqual([
    { kind: 'create', threadId: 'thread-reopened', draftId: STAGED_DRAFT_ID },
    { kind: 'stage-path', draftId: STAGED_DRAFT_ID, path: '/Users/qa/Downloads/notes.pdf' },
  ]);
});

test('Desktop delivers a protected file by its original path when staging refuses it', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const requests: ChatAttachmentRequest[] = [];
  const staging = stagingBridge(requests);
  window.okDesktop = {
    getPathForFile: () => '/Users/qa/.ssh/deploy.pem',
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) =>
        request.kind === 'stage-path'
          ? { ok: false, reason: 'protected' }
          : staging.dispatch(request),
    },
  } as unknown as OkDesktopBridge;
  const { result } = renderDesktopAttachments((message) => {
    throw new Error(message);
  });
  await act(() =>
    result.current.ingestFiles([
      new File([new Uint8Array([0, 255])], 'deploy.pem', { type: 'application/x-pem-file' }),
    ]),
  );
  expect(result.current.refusedAttachments).toEqual([]);
  expect(result.current.pendingAttachments).toEqual([
    {
      kind: 'path',
      path: '/Users/qa/.ssh/deploy.pem',
      name: 'deploy.pem',
      attachmentKind: 'file',
      sizeBytes: 2,
    },
  ]);
  let prepared: Awaited<ReturnType<typeof result.current.prepareSubmission>> = null;
  await act(async () => {
    prepared = await result.current.prepareSubmission();
  });
  expect(prepared).toEqual({
    attachments: [expect.objectContaining({ path: '/Users/qa/.ssh/deploy.pem' })],
    attachmentDraftId: undefined,
  });
});

test('a pasted protected file without a path is refused with a reason that names it', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const staging = stagingBridge();
  window.okDesktop = {
    getPathForFile: () => null,
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) =>
        request.kind === 'stage' && request.name === '.env'
          ? { ok: false, reason: 'protected' }
          : staging.dispatch(request),
    },
  } as unknown as OkDesktopBridge;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errors: string[] = [];
  const { result } = renderDesktopAttachments((message) => errors.push(message));
  await act(() =>
    result.current.ingestFiles([
      new File(['TOKEN=x'], '.env', { type: 'text/plain' }),
      new File([new Uint8Array([0, 255])], 'kept.pdf', { type: 'application/pdf' }),
    ]),
  );
  const reason = ".env looks like a credentials file, so it wasn't attached.";
  expect(errors).toEqual([reason]);
  expect(result.current.pendingAttachments).toMatchObject([
    { name: 'kept.pdf', path: stagedPathOf('kept.pdf') },
  ]);
  expect(result.current.refusedAttachments).toMatchObject([{ name: '.env', reason }]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('.env');
  const view = render(
    <I18nProvider i18n={i18n}>
      <PendingImageStrip
        testIdPrefix="protected"
        images={result.current.pendingAttachments}
        uploads={[]}
        refused={result.current.refusedAttachments}
        onRemove={() => {}}
        onRemoveRefused={result.current.removeRefused}
      />
    </I18nProvider>,
  );
  expect(view.getByRole('alert').textContent).toContain(reason);
});

test('clearing a multi-file drop while its first file is still staging stages none of the rest', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const requests: ChatAttachmentRequest[] = [];
  const bridge = stagingBridge(requests);
  const firstStaging = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  window.okDesktop = {
    getPathForFile: (file: File) => `/Users/qa/Downloads/${file.name}`,
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) => {
        if (request.kind === 'stage-path' && request.path.endsWith('/a.pdf')) {
          firstStaging.resolve();
          await releaseFirst.promise;
        }
        return bridge.dispatch(request);
      },
    },
  } as unknown as OkDesktopBridge;
  const { result } = renderHook(
    () =>
      useComposerAttachments({ absPathOf: window.okDesktop?.getPathForFile, onError: () => {} }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );
  let ingesting: Promise<void> = Promise.resolve();
  act(() => {
    ingesting = result.current.ingestFiles(
      ['a.pdf', 'b.pdf', 'c.pdf'].map((name) => new File(['x'], name, { type: 'application/pdf' })),
    );
  });
  await firstStaging.promise;

  act(() => result.current.clear());
  releaseFirst.resolve();
  await act(() => ingesting);

  expect(
    requests.flatMap((request) => (request.kind === 'stage-path' ? [request.path] : [])),
  ).toEqual(['/Users/qa/Downloads/a.pdf']);
  expect(result.current.pendingAttachments).toEqual([]);
  expect(result.current.pendingUploads).toEqual([]);

  await act(() =>
    result.current.ingestFiles([new File(['x'], 'd.pdf', { type: 'application/pdf' })]),
  );
  const creates = requests.filter((request) => request.kind === 'create').length;
  await act(async () => {
    expect(await result.current.prepareSubmission()).toMatchObject({
      attachmentDraftId: STAGED_DRAFT_ID,
    });
  });

  expect(requests.filter((request) => request.kind === 'create')).toHaveLength(creates);
  expect(
    requests.flatMap((request) => (request.kind === 'stage-path' ? [request.path] : [])),
  ).toEqual(['/Users/qa/Downloads/a.pdf', '/Users/qa/Downloads/d.pdf']);
});

function shareThatStopsAnswering() {
  const staging = stagingBridge();
  const share = { answering: true };
  window.okDesktop = {
    getPathForFile: (file: File) => `/mnt/share/${file.name}`,
    config: { cloudProject: null },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) => {
        if (request.kind === 'stage-path' && request.path.endsWith('/broken.pdf'))
          return { ok: false, reason: 'storage-failed' };
        if (request.kind === 'stage-path' && !share.answering)
          return { ok: false, reason: 'unresponsive' };
        return staging.dispatch(request);
      },
    },
  } as unknown as OkDesktopBridge;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return share;
}

test('a staged file whose share stops answering before it is copied for Send is refused with a reason to try again', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const share = shareThatStopsAnswering();
  const { result } = renderDesktopAttachments();
  await act(() =>
    result.current.ingestFiles(
      ['report.pdf', 'broken.pdf'].map(
        (name) => new File(['x'], name, { type: 'application/pdf' }),
      ),
    ),
  );
  expect(result.current.pendingAttachments).toMatchObject([{ path: stagedPathOf('report.pdf') }]);
  share.answering = false;

  let prepared: Awaited<ReturnType<typeof result.current.prepareSubmission>> | undefined;
  await act(async () => {
    prepared = await result.current.prepareSubmission();
  });

  expect(prepared).toBeNull();
  expect(result.current.refusedAttachments).toContainEqual(
    expect.objectContaining({
      name: 'report.pdf',
      reason: "report.pdf couldn't be reached, so it wasn't attached. Try adding it again.",
    }),
  );
});

test('a file whose share stops answering does not hold back the files already staged when Send goes out', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const share = shareThatStopsAnswering();
  const { result } = renderDesktopAttachments();
  await act(() =>
    result.current.ingestFiles([new File(['x'], 'report.pdf', { type: 'application/pdf' })]),
  );
  share.answering = false;
  await act(() =>
    result.current.ingestFiles([new File(['y'], 'hung-drop.txt', { type: 'text/plain' })]),
  );
  expect(result.current.refusedAttachments).toMatchObject([
    {
      name: 'hung-drop.txt',
      reason: "hung-drop.txt couldn't be reached, so it wasn't attached. Try adding it again.",
    },
  ]);

  let prepared: Awaited<ReturnType<typeof result.current.prepareSubmission>> | undefined;
  await act(async () => {
    prepared = await result.current.prepareSubmission();
  });

  expect(prepared).toEqual({
    attachments: [
      expect.objectContaining({ name: 'report.pdf', path: stagedPathOf('report.pdf') }),
    ],
    attachmentDraftId: STAGED_DRAFT_ID,
  });
});

function AttachmentI18n({ children }: { children: ReactNode }) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

function renderAttachmentHook(
  useAttachments: () => ReturnType<typeof useComposerAttachments>,
  { wrapper = AttachmentI18n }: { wrapper?: typeof AttachmentI18n } = {},
) {
  return renderHook(useAttachments, { wrapper });
}

function renderAttachments(onError: (message: string) => void = () => {}) {
  return renderAttachmentHook(() => useComposerAttachments({ onError }));
}

describe('useComposerAttachments', () => {
  test('a hidden thread composer retains its ready attachments when shown again', async () => {
    window.okDesktop = {
      getPathForFile: () => '/Downloads/receipt.pdf',
      chatAttachments: stagingBridge(),
    } as unknown as OkDesktopBridge;
    let mode: 'visible' | 'hidden' = 'visible';
    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>
        <Activity mode={mode}>{children}</Activity>
      </I18nProvider>
    );
    const { result, rerender } = renderAttachmentHook(
      () =>
        useComposerAttachments({
          threadId: 'thread-one',
          absPathOf: window.okDesktop?.getPathForFile,
          onError: () => {},
        }),
      { wrapper },
    );
    await act(() =>
      result.current.ingestFiles([
        new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' }),
      ]),
    );
    const ready = result.current.pendingAttachments;
    expect(ready).toHaveLength(1);
    mode = 'hidden';
    rerender();
    mode = 'visible';
    rerender();
    expect(result.current.pendingAttachments).toEqual(ready);
  });

  test('a hidden composer finishes its own pending attachment when shown again', async () => {
    window.okDesktop = {
      getPathForFile: () => '/Downloads/pending.pdf',
      chatAttachments: stagingBridge(),
    } as unknown as OkDesktopBridge;
    let mode: 'visible' | 'hidden' = 'visible';
    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>
        <Activity mode={mode}>{children}</Activity>
      </I18nProvider>
    );
    const { result, rerender } = renderAttachmentHook(
      () =>
        useComposerAttachments({
          threadId: 'thread-one',
          absPathOf: window.okDesktop?.getPathForFile,
          onError: () => {},
        }),
      { wrapper },
    );
    let preparation: Promise<void> | undefined;
    act(() => {
      preparation = result.current.ingestFiles([
        new File([new Uint8Array([0, 255])], 'pending.pdf', { type: 'application/pdf' }),
      ]);
    });
    expect(result.current.pendingUploads).toHaveLength(1);
    mode = 'hidden';
    rerender();
    await act(async () => {
      await preparation;
    });
    mode = 'visible';
    rerender();
    expect(result.current.pendingAttachments).toMatchObject([
      { kind: 'path', path: stagedPathOf('pending.pdf') },
    ]);
    expect(result.current.pendingUploads).toHaveLength(0);
  });

  test.each([
    ['local', '/project'],
    ['cloud sync off', undefined],
  ])('Desktop %s delivers the same paths and deduplicates a mixed drop', async (host, root) => {
    const errors: string[] = [];
    window.okDesktop = {
      getPathForFile: (file: File) =>
        file.name === 'inside.txt'
          ? `${root ?? '/Downloads'}/inside.txt`
          : `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
      platform: 'darwin',
      config: { cloudProject: host === 'local' ? null : { projectUrl: 'https://cloud/project' } },
      cloud: { getFolderState: async () => (root === undefined ? null : { folder: root }) },
    } as unknown as OkDesktopBridge;
    const { result } = renderAttachmentHook(() =>
      useComposerAttachments({
        absPathOf: window.okDesktop?.getPathForFile,
        workspaceContentDir: host === 'local' ? root : undefined,
        onError: (message) => errors.push(message),
      }),
    );
    const pdf = new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' });
    await act(() =>
      result.current.ingestFiles([
        pdf,
        pdf,
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
        new File(['inside'], 'inside.txt', { type: 'text/plain' }),
      ]),
    );
    expect(result.current.pendingAttachments).toHaveLength(3);
    expect(result.current.pendingAttachments[0]).toEqual({
      kind: 'path',
      path: stagedPathOf('receipt.pdf'),
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 2,
    });
    expect(result.current.pendingAttachments[1]).toMatchObject({
      kind: 'blob',
      path: stagedPathOf('notes.txt'),
      data: 'notes',
    });
    expect(result.current.pendingAttachments[2]).toMatchObject(
      root === undefined
        ? { kind: 'blob', path: stagedPathOf('inside.txt') }
        : { kind: 'file', path: 'inside.txt' },
    );
    expect(errors).toEqual([]);
  });

  test('interleaved Desktop images retain both paths when only one inline copy fits', async () => {
    window.okDesktop = {
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
    } as unknown as OkDesktopBridge;
    const errors: string[] = [];
    const { result } = renderAttachmentHook(() =>
      useComposerAttachments({
        absPathOf: window.okDesktop?.getPathForFile,
        onError: (message) => errors.push(message),
      }),
    );
    const file = (name: string) =>
      new File([new Uint8Array(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6))], name, {
        type: 'image/png',
      });
    await act(() =>
      Promise.all([
        result.current.ingestFiles([file('one.png')]),
        result.current.ingestFiles([file('two.png')]),
      ]),
    );
    const kept = result.current.pendingAttachments;
    expect(kept.map((part) => 'path' in part && part.path).sort()).toEqual([
      stagedPathOf('one.png'),
      stagedPathOf('two.png'),
    ]);
    expect(kept.map((part) => part.kind).sort()).toEqual(['image', 'path']);
    expect(errors).toEqual([]);
  });

  test('an allowed image becomes a pending attachment with its bytes base64-encoded', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([makeImageFile('shot.png')]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(result.current.pendingAttachments[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      data: DROP_TEST_PNG_BASE64,
      name: 'shot.png',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  test('a disallowed image type is reported through onError and never attaches', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([
        new File([makeImageFile()], 'scan.tiff', { type: 'image/tiff' }),
      ]);
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('image/tiff');
    expect(result.current.pendingAttachments).toEqual([]);
  });

  test('a non-image file with no path resolver travels with the message', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([new File(['notes'], 'notes.txt', { type: 'text/plain' })]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(result.current.pendingAttachments[0]).toEqual({
      kind: 'blob',
      data: 'notes',
      textPayload: true,
      mimeType: 'text/plain',
      name: 'notes.txt',
      sizeBytes: 5,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  test('text files without a project path count toward the per-message budget', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);
    const nearHalf = Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6);

    await act(async () => {
      await result.current.ingestFiles([
        new File(['a'.repeat(nearHalf)], 'one.log', { type: 'text/plain' }),
        new File(['b'.repeat(nearHalf)], 'two.log', { type: 'text/plain' }),
      ]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(result.current.pendingAttachments[0]).toMatchObject({ kind: 'blob', name: 'one.log' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain(
      `${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / 1024)} KB`,
    );
  });

  test('a file too large to send is reported by name and never attaches', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([
        new File([new Uint8Array(MAX_TOTAL_ATTACHMENT_BYTES + 1)], 'huge.log', {
          type: 'text/plain',
        }),
      ]);
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('huge.log');
    expect(result.current.pendingAttachments).toEqual([]);
  });

  test('binary files with no path are refused together, in one notice that names them', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([
        new File([new Uint8Array([0xff, 0xfe, 0xfd])], 'receipt.pdf', { type: 'application/pdf' }),
        new File([new Uint8Array([0xc3, 0x28])], 'archive.zip', { type: 'application/zip' }),
      ]);
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBe(
      "receipt.pdf and archive.zip aren't text files, so they can't be sent with the message. Mention them with @ once they're in your brain.",
    );
    expect(result.current.pendingAttachments).toEqual([]);
  });

  test('attachments past the per-message byte budget are refused instead of oversizing the frame', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);
    const halfBudget = new File(
      [new Uint8Array(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6))],
      'big.png',
      {
        type: 'image/png',
      },
    );
    const second = new File(
      [new Uint8Array(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6))],
      'big2.png',
      {
        type: 'image/png',
      },
    );

    await act(async () => {
      await result.current.ingestFiles([halfBudget, second]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(result.current.pendingAttachments[0]).toMatchObject({ name: 'big.png' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain(
      `${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / 1024)} KB`,
    );
  });

  test('photos too big to send whole attach as copies shrunk to fit the message', async () => {
    stubImageCanvas({ width: 4000, height: 3000, bytesPerPixel: 0.15 });
    const onError = vi.fn();
    const { result } = renderAttachments(onError);
    const photo = (name: string) =>
      new File([new Uint8Array(MAX_TOTAL_ATTACHMENT_BYTES * 3)], name, { type: 'image/png' });

    await act(async () => {
      await result.current.ingestFiles([photo('one.png'), photo('two.png')]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(2);
    });
    const sizes = result.current.pendingAttachments.map((part) =>
      part.kind === 'image' ? part.sizeBytes : undefined,
    );
    expect(
      result.current.pendingAttachments.map((part) => part.kind === 'image' && part.mimeType),
    ).toEqual(['image/webp', 'image/webp']);
    expect(sizes.reduce((sum = 0, size = 0) => sum + size, 0)).toBeLessThanOrEqual(
      MAX_TOTAL_ATTACHMENT_BYTES,
    );
    expect(onError).not.toHaveBeenCalled();
  });

  test('a shrunk copy refused by the message budget is logged as that copy', async () => {
    stubImageCanvas({ width: 4000, height: 3000, bytesPerPixel: 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onError = vi.fn();
    const { result } = renderAttachments(onError);
    const photoBytes = MAX_TOTAL_ATTACHMENT_BYTES * 3;

    await act(async () => {
      await result.current.ingestFiles([
        new File(['a'.repeat(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.85))], 'notes.txt', {
          type: 'text/plain',
        }),
        new File([new Uint8Array(photoBytes)], 'photo.png', { type: 'image/png' }),
      ]);
    });

    await waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(result.current.pendingAttachments).toHaveLength(1);
    const refusal = warn.mock.calls.find(
      ([tag, detail]) =>
        tag === '[acp-attachment] refused' &&
        (detail as { reason?: string }).reason === 'total-too-large',
    )?.[1] as { mimeType: string; sizeBytes: number } | undefined;
    expect(refusal?.mimeType).toBe('image/webp');
    expect(refusal?.sizeBytes).toBeLessThanOrEqual(MAX_TOTAL_ATTACHMENT_BYTES);
    expect(refusal?.sizeBytes).not.toBe(photoBytes);
  });

  test('a refused file is logged with its size and reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderAttachments(() => {});

    await act(async () => {
      await result.current.ingestFiles([
        new File([new Uint8Array(MAX_TOTAL_ATTACHMENT_BYTES + 1)], 'huge.log', {
          type: 'text/plain',
        }),
      ]);
    });

    expect(warn).toHaveBeenCalledWith(
      '[acp-attachment] refused',
      expect.objectContaining({
        surface: 'composer',
        reason: 'file-too-large',
        sizeBytes: MAX_TOTAL_ATTACHMENT_BYTES + 1,
      }),
    );
  });

  test('an in-flight read shows a placeholder that clears once the attachment lands', async () => {
    const { result } = renderAttachments();

    let settled: Promise<void> | undefined;
    act(() => {
      settled = result.current.ingestFiles([makeImageFile('slow.png')]);
    });
    expect(result.current.pendingUploads).toHaveLength(1);
    expect(result.current.pendingUploads[0]).toMatchObject({ name: 'slow.png' });

    await act(async () => {
      await settled;
    });
    expect(result.current.pendingUploads).toEqual([]);
    expect(result.current.pendingAttachments).toHaveLength(1);
  });

  test('clearing mid-ingest keeps a late-resolving read from resurrecting the attachment', async () => {
    const { result } = renderAttachments();

    let settled: Promise<void> | undefined;
    act(() => {
      settled = result.current.ingestFiles([makeImageFile('late.png')]);
    });
    expect(result.current.pendingUploads).toHaveLength(1);

    act(() => {
      result.current.clear();
    });
    expect(result.current.pendingUploads).toEqual([]);
    expect(result.current.pendingAttachments).toEqual([]);

    await act(async () => {
      await settled;
    });
    expect(result.current.pendingAttachments).toEqual([]);
    expect(result.current.pendingUploads).toEqual([]);
  });

  test('a batch abandoned by clear() reports nothing for the files it threw away', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    let settled: Promise<void> | undefined;
    act(() => {
      settled = result.current.ingestFiles([
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      ]);
    });

    act(() => {
      result.current.clear();
    });

    await act(async () => {
      await settled;
    });
    expect(onError).not.toHaveBeenCalled();
    expect(result.current.pendingAttachments).toEqual([]);
  });

  test('a non-image workspace file attaches as a path reference', async () => {
    const onError = vi.fn();
    const { result } = renderAttachmentHook(() =>
      useComposerAttachments({
        onError,
        absPathOf: () => '/tmp/project/notes/readme.md',
        workspaceContentDir: '/tmp/project',
        pathSeparator: '/',
      }),
    );

    await act(async () => {
      await result.current.ingestFiles([
        new File(['hello'], 'readme.md', { type: 'text/markdown' }),
      ]);
    });

    expect(result.current.pendingAttachments).toEqual([
      { kind: 'file', path: 'notes/readme.md', name: 'readme.md' },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  test('a file whose bytes cannot be read is reported and skipped', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onError = vi.fn();
    const { result } = renderAttachments(onError);
    const unreadable = { name: 'broken.png', type: 'image/png', size: 4 } as unknown as File;

    await act(async () => {
      await result.current.ingestFiles([unreadable, makeImageFile('after.png')]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('broken.png');
    expect(result.current.pendingAttachments[0]).toMatchObject({ name: 'after.png' });
  });

  test('removeAt removes only the addressed attachment and clear empties the strip', async () => {
    const { result } = renderAttachments();

    await act(async () => {
      await result.current.ingestFiles([makeImageFile('first.png'), makeImageFile('second.png')]);
    });
    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(2);
    });

    act(() => {
      result.current.removeAt(0);
    });
    expect(result.current.pendingAttachments).toHaveLength(1);
    expect(result.current.pendingAttachments[0]).toMatchObject({ name: 'second.png' });

    act(() => {
      result.current.clear();
    });
    expect(result.current.pendingAttachments).toEqual([]);
  });
});

test('failed staging stays refused until removed while ready files can send', async () => {
  window.okDesktop = {
    getPathForFile: (file: File) => (file.name === 'ready.pdf' ? '/Downloads/ready.pdf' : null),
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) =>
        request.kind === 'stage'
          ? { ok: false, reason: 'storage-failed' }
          : stagingBridge().dispatch(request),
    },
  } as unknown as OkDesktopBridge;
  const { result } = renderAttachmentHook(() =>
    useComposerAttachments({
      absPathOf: window.okDesktop?.getPathForFile,
      onError: () => {},
    }),
  );
  await act(() =>
    result.current.ingestFiles([
      new File(['broken'], 'refused.pdf', { type: 'application/pdf' }),
      new File(['ready'], 'ready.pdf', { type: 'application/pdf' }),
    ]),
  );
  expect(result.current.refusedAttachments).toMatchObject([{ name: 'refused.pdf' }]);
  expect(result.current.refusedAttachments[0]?.reason).toBe(
    "Couldn't save a copy of refused.pdf to attach it.",
  );
  expect(result.current.pendingAttachments).toHaveLength(1);
  await act(async () => {
    await result.current.prepareToSend();
  });
  act(() => result.current.clearSent());
  expect(result.current.pendingAttachments).toHaveLength(0);
  expect(result.current.refusedAttachments).toHaveLength(1);
  act(() => result.current.removeRefused(result.current.refusedAttachments[0].id));
  expect(result.current.refusedAttachments).toHaveLength(0);
});

test('missing paths become refused and an unavailable Desktop probe still permits delivery', async () => {
  const seen: string[] = [];
  window.okDesktop = {
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: async ({ path }: { path: string }) => {
        seen.push(path);
        return path === 'gone.pdf' ? 'missing' : 'unreadable';
      },
    },
  } as unknown as OkDesktopBridge;
  const { result } = renderAttachmentHook(() =>
    useComposerAttachments({ absPathOf: window.okDesktop?.getPathForFile, onError: () => {} }),
  );
  await act(() =>
    result.current.ingestFiles(
      ['gone.pdf', 'private.pdf'].map((name) => new File(['x'], name, { type: 'application/pdf' })),
    ),
  );
  let ready: readonly unknown[] | null = [];
  await act(async () => {
    ready = await result.current.prepareToSend();
  });
  expect(seen).toEqual(['gone.pdf', 'private.pdf']);
  expect(ready).toMatchObject([{ path: stagedPathOf('private.pdf') }]);
  expect(result.current.refusedAttachments).toMatchObject([
    { name: 'gone.pdf', reason: 'This file is no longer available. Attach it again.' },
  ]);
});

test('Cloud ingestion exposes pending files before its folder lookup and clears on cancellation', async () => {
  const { promise: folder, resolve: release } = Promise.withResolvers<{ folder: string }>();
  window.okDesktop = {
    config: { cloudProject: { projectUrl: 'https://cloud.test/project' } },
    cloud: { getFolderState: () => folder },
    getPathForFile: () => '/Downloads/notes.txt',
  } as unknown as OkDesktopBridge;
  const { result } = renderAttachments();
  let ingest: Promise<void> | undefined;
  act(() => {
    ingest = result.current.ingestFiles([new File(['notes'], 'notes.txt', { type: 'text/plain' })]);
  });
  try {
    expect(result.current.pendingUploads.map((file) => file.name)).toEqual(['notes.txt']);
    act(() => result.current.clear());
    await act(async () => {
      release({ folder: '/bound' });
      await ingest;
    });
    expect(result.current.pendingUploads).toEqual([]);
    expect(result.current.pendingAttachments).toEqual([]);
  } finally {
    await act(async () => {
      release({ folder: '/bound' });
      await ingest;
    });
  }
});
