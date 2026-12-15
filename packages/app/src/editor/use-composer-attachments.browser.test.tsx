import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { fileToImageAttachment, MAX_IMAGE_BYTES } from '@/lib/acp/image-attachment';
import { STAGED_DRAFT_ID, stagedPathOf, stagingBridge } from './composer-drop.test-helper';
import { useComposerAttachments } from './use-composer-attachments';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
  const thumbnail = view.getByAltText<HTMLImageElement>('original.png');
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
  const staged: Uint8Array[] = [];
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
      dispatch: async (request) => {
        if (request.kind === 'create')
          return {
            ok: true,
            kind: 'create',
            draftId: '93770000-0000-4000-8000-000000000003',
            directory: '/private/uploads/parallel',
          };
        if (request.kind === 'stage') {
          staged.push(request.bytes);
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
    expect(await crypto.subtle.digest('SHA-256', staged[0])).toEqual(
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
