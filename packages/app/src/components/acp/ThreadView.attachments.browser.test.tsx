import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import { stagingBridge } from '../../editor/composer-drop.test-helper';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

const sent: string[] = [];
class Socket {
  static OPEN = 1;
  readyState = 1;
  send(raw: string): void {
    sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}
afterEach(() => {
  cleanup();
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  delete window.okDesktop;
  sent.length = 0;
});

test('a local frame refusal leaves the rich composer and attachment visible in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://frame-budget/collab/thread');
  const info: ThreadInfo = {
    threadId: 'budget-browser',
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
  };
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <ThreadView info={info} />
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Keep this exact instruction' }],
      },
    ],
  };
  await act(async () =>
    stageThreadDraftContent(info.threadId, {
      doc,
      attachments: [
        {
          kind: 'blob',
          name: 'Passage',
          mimeType: 'text/plain',
          textPayload: true,
          data: '界'.repeat(400_000),
          sizeBytes: 1_200_000,
        },
      ],
    }),
  );
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  expect(composer.textContent).toContain('Keep this exact instruction');
  const beforeHtml = composer.innerHTML;
  fireEvent.click(screen.getByTestId('agent-thread-send'));
  const notice = await screen.findByRole('alert');
  expect(notice.textContent).toContain('Message too large');
  expect(composer.textContent).toContain('Keep this exact instruction');
  expect(composer.innerHTML).toBe(beforeHtml);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Passage' })).toBeDefined());
  expect(notice.getBoundingClientRect().height).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Passage' }));
  fireEvent.click(screen.getByTestId('agent-thread-send'));
  await waitFor(() =>
    expect(sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(true),
  );
  const pending = sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (pending?.op !== 'prompt') throw new Error('No pending send');
  await act(async () =>
    stageThreadDraftContent(info.threadId, {
      doc: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'A newer unrelated draft' }] },
        ],
      },
      attachments: [],
    }),
  );
  await act(async () =>
    client.receiveServerFrame(
      JSON.stringify({
        op: 'error',
        code: 'bad-frame',
        reqId: pending.reqId,
        message: 'The earlier send was rejected',
      }),
    ),
  );
  await screen.findByText('The earlier send was rejected');
  expect(composer.textContent).toBe('A newer unrelated draft');
  query.clear();
});

test('replayed path chips and inline thumbnails remain visible and open their preview in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://attachment-replay/collab/thread');
  const info: ThreadInfo = {
    threadId: 'replay-browser',
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
  };
  const canvas = document.createElement('canvas');
  canvas.width = 20;
  canvas.height = 10;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('No canvas context');
  context.fillStyle = '#123456';
  context.fillRect(0, 0, 20, 10);
  const src = canvas.toDataURL('image/png');
  const data = src.split(',')[1];
  if (data === undefined) throw new Error('No encoded image');
  const replay = JSON.stringify({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      {
        kind: 'user_message',
        content: 'Review these files',
        ts: 1,
        attachments: [
          {
            kind: 'path',
            name: 'outside-report.pdf',
            path: '/missing/outside-report.pdf',
            attachmentKind: 'file',
            sizeBytes: 123,
          },
          {
            kind: 'image',
            name: 'original-large.png',
            path: '/missing/original-large.png',
            mimeType: 'image/png',
            data,
          },
        ],
      },
      { kind: 'attachment_dropped', reason: 'file-unavailable', attachmentKind: 'file', ts: 2 },
    ],
  });
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(replay);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mount = () =>
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TooltipProvider>
            <ThreadView info={info} />
          </TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
  const first = mount();
  expect(screen.getByText('@outside-report.pdf').getBoundingClientRect().width).toBeGreaterThan(0);
  first.unmount();
  client.setUrl(null);
  client.setUrl('ws://attachment-replay/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(replay);
  mount();
  const chip = screen.getByText('@outside-report.pdf');
  expect(chip.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(chip.closest('[title]')?.getAttribute('title')).toBe('/missing/outside-report.pdf');
  const image = screen.getByRole<HTMLImageElement>('img', { name: 'original-large.png' });
  await waitFor(() => expect(image.naturalWidth).toBe(20));
  expect(image.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(image.src).toBe(src);
  expect(
    screen.getByText("An attachment wasn't sent. Attach it again.").getBoundingClientRect().height,
  ).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'original-large.png' }));
  const preview = await screen.findByTestId('agent-thread-image-preview');
  const expanded = preview.querySelector('img');
  if (expanded === null) throw new Error('No preview image');
  await waitFor(() => expect(expanded.naturalWidth).toBe(20));
  expect(expanded.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(expanded.src).toBe(src);
  query.clear();
});

test('a dropped file shows its pending chip without reading its size or date while Desktop has not answered, in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://unanswered-share/collab/thread');
  const info: ThreadInfo = {
    threadId: 'unanswered-share',
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
  };
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const metadataReads: string[] = [];
  const sizeOf = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get;
  const lastModifiedOf = Object.getOwnPropertyDescriptor(File.prototype, 'lastModified')?.get;
  if (sizeOf === undefined || lastModifiedOf === undefined)
    throw new Error('No file metadata getters');
  const sizeSpy = vi.spyOn(Blob.prototype, 'size', 'get').mockImplementation(function (this: Blob) {
    if (this instanceof File) metadataReads.push(`size of ${this.name}`);
    return sizeOf.call(this);
  });
  const lastModifiedSpy = vi
    .spyOn(File.prototype, 'lastModified', 'get')
    .mockImplementation(function (this: File) {
      metadataReads.push(`date of ${this.name}`);
      return lastModifiedOf.call(this);
    });
  onTestFinished(() => {
    sizeSpy.mockRestore();
    lastModifiedSpy.mockRestore();
  });
  const staging = stagingBridge();
  const stalled: ChatAttachmentRequest[] = [];
  let answerStaging: (() => void) | undefined;
  window.okDesktop = {
    getPathForFile: (file: File) => `/mnt/unanswered-share/${file.name}`,
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: {
      dispatch: (request: ChatAttachmentRequest) => {
        if (request.kind !== 'stage-path') return staging.dispatch(request);
        stalled.push(request);
        return new Promise((resolve) => {
          answerStaging = () => resolve(staging.dispatch(request));
        });
      },
    },
  } as unknown as OkDesktopBridge;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <ThreadView info={info} />
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  const root = view.container.querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error('No thread drop target');
  const dropped = new DataTransfer();
  dropped.items.add(
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'share-photo.png', { type: 'image/png' }),
  );

  act(() => {
    root.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropped }),
    );
  });

  const pending = await screen.findByRole('img', { name: 'Uploading share-photo.png' });
  expect(pending.getBoundingClientRect().width).toBeGreaterThan(0);
  await waitFor(() =>
    expect(stalled).toEqual([
      expect.objectContaining({
        kind: 'stage-path',
        path: '/mnt/unanswered-share/share-photo.png',
      }),
    ]),
  );
  expect(metadataReads).toEqual([]);

  await act(async () => {
    answerStaging?.();
  });

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove share-photo.png' })).toBeDefined(),
  );
  expect(screen.queryByRole('img', { name: 'Uploading share-photo.png' })).toBeNull();
  query.clear();
});

test('a file dropped into a reopened thread is staged in the draft folder that thread was granted, in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://reopened-draft/collab/thread');
  const draftId = '7d3c1b52-0b8e-4f6a-9d21-5f4e8a2c9b10';
  const info: ThreadInfo = {
    threadId: 'reopened-browser',
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
    attachmentDraftId: draftId,
  };
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const requests: ChatAttachmentRequest[] = [];
  window.okDesktop = {
    getPathForFile: (file: File) => `/Users/qa/Downloads/${file.name}`,
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: stagingBridge(requests),
  } as unknown as OkDesktopBridge;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <ThreadView info={info} />
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  const root = view.container.querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error('No thread drop target');
  const dropped = new DataTransfer();
  dropped.items.add(new File(['%PDF'], 'receipt.pdf', { type: 'application/pdf' }));

  act(() => {
    root.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropped }),
    );
  });

  await waitFor(() =>
    expect(requests).toContainEqual({ kind: 'create', threadId: info.threadId, draftId }),
  );
  expect(requests.some((request) => request.kind === 'create' && request.draftId !== draftId)).toBe(
    false,
  );
  query.clear();
});

test('a file whose share stops answering is refused with a reason to try again, and Send goes out, in Chromium', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://unresponsive-share/collab/thread');
  const info: ThreadInfo = {
    threadId: 'unresponsive-share-browser',
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
  };
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const staging = stagingBridge();
  window.okDesktop = {
    getPathForFile: (file: File) => `/mnt/share/${file.name}`,
    config: { cloudProject: null, projectPath: '', capabilities: { localFs: true } },
    chatAttachments: {
      dispatch: async (request: ChatAttachmentRequest) =>
        request.kind === 'stage-path'
          ? { ok: false, reason: 'unresponsive' }
          : staging.dispatch(request),
    },
  } as unknown as OkDesktopBridge;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <ThreadView info={info} />
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  await act(async () =>
    stageThreadDraftContent(info.threadId, {
      doc: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Read the attached log' }] },
        ],
      },
      attachments: [],
    }),
  );
  const root = view.container.querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error('No thread drop target');
  const dropped = new DataTransfer();
  dropped.items.add(new File(['server log'], 'hung-drop.txt', { type: 'text/plain' }));

  act(() => {
    root.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropped }),
    );
  });

  const refused = await screen.findByTestId('agent-thread-refused-attachment');
  expect(refused.textContent).toContain('hung-drop.txt');
  expect(refused.textContent).toMatch(/try .*again/i);
  expect(screen.queryByTestId('agent-thread-pending-upload')).toBeNull();
  const send = screen.getByTestId('agent-thread-send');
  await waitFor(() => expect(send.hasAttribute('disabled')).toBe(false));
  fireEvent.click(send);
  await waitFor(() =>
    expect(sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(true),
  );
  query.clear();
});
