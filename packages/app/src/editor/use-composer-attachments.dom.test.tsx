import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { stagedPathOf, stagingBridge } from '@/editor/composer-drop.test-helper';
import { useComposerAttachments } from '@/editor/use-composer-attachments';
import { MAX_TOTAL_ATTACHMENT_BYTES } from '@/lib/acp/image-attachment';
import { stubImageCanvas } from '@/lib/acp/image-canvas.test-helper';

i18n.load('en', {});
i18n.activate('en');

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47];
const PNG_BASE64 = btoa(String.fromCharCode(...PNG_BYTES));

function pngFile(name: string) {
  return new File([new Uint8Array(PNG_BYTES)], name, { type: 'image/png' });
}

function renderAttachments(onError: (message: string) => void = () => {}) {
  return renderHook(() => useComposerAttachments({ onError }));
}

afterEach(() => {
  delete window.okDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useComposerAttachments', () => {
  test('a hidden thread composer retains its ready attachments when shown again', async () => {
    window.okDesktop = {
      getPathForFile: () => '/Downloads/receipt.pdf',
      chatAttachments: stagingBridge(),
    } as unknown as OkDesktopBridge;
    let mode: 'visible' | 'hidden' = 'visible';
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Activity mode={mode}>{children}</Activity>
    );
    const { result, rerender } = renderHook(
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
      <Activity mode={mode}>{children}</Activity>
    );
    const { result, rerender } = renderHook(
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
    const { result } = renderHook(() =>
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
    const { result } = renderHook(() =>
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
    expect(result.current.pendingAttachments).toHaveLength(2);
    expect(result.current.pendingAttachments.map((part) => 'path' in part && part.path)).toEqual([
      stagedPathOf('one.png'),
      stagedPathOf('two.png'),
    ]);
    expect(result.current.pendingAttachments.map((part) => part.kind)).toEqual(['image', 'path']);
    expect(errors).toEqual([]);
  });

  test('an allowed image becomes a pending attachment with its bytes base64-encoded', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([pngFile('shot.png')]);
    });

    await waitFor(() => {
      expect(result.current.pendingAttachments).toHaveLength(1);
    });
    expect(result.current.pendingAttachments[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      data: PNG_BASE64,
      name: 'shot.png',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  test('a disallowed image type is reported through onError and never attaches', async () => {
    const onError = vi.fn();
    const { result } = renderAttachments(onError);

    await act(async () => {
      await result.current.ingestFiles([
        new File([new Uint8Array(PNG_BYTES)], 'scan.tiff', { type: 'image/tiff' }),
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
      settled = result.current.ingestFiles([pngFile('slow.png')]);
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
      settled = result.current.ingestFiles([pngFile('late.png')]);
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
    const { result } = renderHook(() =>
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
      await result.current.ingestFiles([unreadable, pngFile('after.png')]);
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
      await result.current.ingestFiles([pngFile('first.png'), pngFile('second.png')]);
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
  const { result } = renderHook(() =>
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
  const { result } = renderHook(() =>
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
