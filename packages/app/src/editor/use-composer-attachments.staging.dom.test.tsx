// @vitest-environment jsdom
import { File as NativeFile } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openAsBlob,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  type AttachmentPart,
  parseThreadClientFrame,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { i18n } from '@lingui/core';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { MAX_IMAGE_BYTES } from '@/lib/acp/image-attachment';
import { stubImageCanvas } from '@/lib/acp/image-canvas.test-helper';
import { launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import { registerChatAttachmentIpc } from '../../../desktop/src/main/chat-attachment-ipc.ts';
import { attachmentSourcesHere } from '../../../desktop/src/main/chat-attachment-source.ts';
import { createChatAttachments } from '../../../desktop/src/main/chat-attachments.ts';
import { checkTargetExists } from '../../../desktop/src/main/check-target-exists.ts';
import { createChatAttachmentBridge } from '../../../desktop/src/preload/chat-attachment-bridge.ts';
import { createInvoker } from '../../../desktop/src/shared/ipc-invoke.ts';
import { ComposerMentionInput } from './ComposerMentionInput';
import { consumeComposerFilePaste } from './composer-attachment-paste';
import { makeFilesDataTransfer } from './composer-drop.test-helper';
import { useComposerAttachments } from './use-composer-attachments';

const stagingProbe = vi.hoisted(() => ({
  beforeMkdir: async (_path: unknown): Promise<void> => {},
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
      await stagingProbe.beforeMkdir(args[0]);
      return fs.mkdir(...args);
    },
  };
});

type IpcMain = Parameters<typeof registerChatAttachmentIpc>[0]['ipc'];
type IpcEvent = Parameters<Parameters<typeof registerChatAttachmentIpc>[0]['brainForSender']>[0];
type IpcRenderer = Parameters<typeof createInvoker>[0];
let home: string;
let client: AgentThreadClient;
let desktop: OkDesktopBridge;
let requests: { kind: unknown; pending: boolean; operation: Promise<unknown> }[];
let releaseProbe: () => void;
class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor() {
    Socket.current = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {}
}
const info: ThreadInfo = {
  threadId: 'new-thread',
  agent: { id: 'echo', name: 'Echo', source: 'custom' },
  lastSeq: -1,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  title: 'Thread',
};
beforeEach(() => {
  requests = [];
  releaseProbe = () => {};
  stagingProbe.beforeMkdir = async () => {};
  i18n.load('en', {});
  i18n.activate('en');
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ingest-')));
  const handlers = new Map<string, (event: IpcEvent, ...args: unknown[]) => unknown>();
  const ipc = {
    handle: (key: string, fn: (event: IpcEvent, ...args: unknown[]) => unknown) =>
      handlers.set(key, fn),
  } as unknown as IpcMain;
  registerChatAttachmentIpc({
    ipc,
    attachments: createChatAttachments({ home, sources: attachmentSourcesHere }),
    brainForSender: () => 'project',
  });
  const renderer = {
    invoke: async (key: string, ...args: unknown[]) => {
      const fn = handlers.get(key);
      if (fn === undefined) throw new Error('Missing IPC handler');
      const cloned = structuredClone(args);
      const request = cloned[0];
      if (
        typeof request === 'object' &&
        request !== null &&
        'bytes' in request &&
        ArrayBuffer.isView(request.bytes)
      ) {
        request.bytes = new Uint8Array(
          request.bytes.buffer,
          request.bytes.byteOffset,
          request.bytes.byteLength,
        );
      }
      const operation = Promise.resolve(fn({} as IpcEvent, ...cloned));
      const tracked = {
        kind:
          typeof request === 'object' && request !== null && 'kind' in request
            ? request.kind
            : undefined,
        pending: true,
        operation,
      };
      requests.push(tracked);
      const outcome = await operation.finally(() => {
        tracked.pending = false;
      });
      if (
        typeof request === 'object' &&
        request !== null &&
        'kind' in request &&
        request.kind === 'stage'
      )
        expect(outcome).toMatchObject({ ok: true });
      return structuredClone(outcome);
    },
  } as unknown as IpcRenderer;
  desktop = {
    chatAttachments: createChatAttachmentBridge(createInvoker(renderer)),
    getPathForFile: () => null,
    platform: 'darwin',
    config: { cloudProject: null },
  } as unknown as OkDesktopBridge;
  window.okDesktop = desktop;
  vi.stubGlobal('WebSocket', Socket);
  client = getAgentThreadClient();
  client.setUrl('ws://project/collab/thread');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
});
afterEach(async () => {
  cleanup();
  client.setUrl(null);
  delete window.okDesktop;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queueMicrotask(releaseProbe);
  try {
    await Promise.all(requests.map((request) => request.operation));
    expect(requests.filter((request) => request.pending).map((request) => request.kind)).toEqual(
      [],
    );
  } finally {
    releaseProbe();
    await Promise.allSettled(requests.map((request) => request.operation));
    rmSync(home, { recursive: true, force: true });
  }
});
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uploadsFolder = () => join(openKnowledgeUserHomeDir(home), 'uploads');
const draftFolderOf = (path: string) =>
  join(uploadsFolder(), relative(uploadsFolder(), path).split(sep)[0] ?? '');

function stagedContents(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== '.record.json')
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .sort();
}

function expectStagedCopy(path: string, bytes: Uint8Array, name: string) {
  expect(relative(uploadsFolder(), path).split(sep)).toEqual([
    expect.stringMatching(UUID),
    digest(bytes),
    name,
  ]);
}

async function createThread(draftId?: string, attachments?: readonly AttachmentPart[]) {
  const launched = client.createThread({
    agent: { source: 'custom', id: 'echo' },
    attachmentDraftId: draftId,
    attachments,
  });
  await waitFor(() =>
    expect(Socket.current.sent.some((raw) => parseThreadClientFrame(raw)?.op === 'create')).toBe(
      true,
    ),
  );
  const frame = Socket.current.sent
    .map(parseThreadClientFrame)
    .find((frame) => frame?.op === 'create');
  if (frame?.op !== 'create') throw new Error('No create frame');
  client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame.reqId, info }));
  await launched;
  return frame;
}

test('a staged screenshot keeps its original bytes and folder through composer-to-thread creation', async () => {
  stubImageCanvas({ width: 4000, height: 3000 });
  const bytes = new Uint8Array(MAX_IMAGE_BYTES * 3).fill(17);
  const file = new File([bytes], 'screen.png', { type: 'image/png' });
  const { result } = renderHook(() =>
    useComposerAttachments({
      absPathOf: desktop.getPathForFile,
      onError: (message) => {
        throw new Error(message);
      },
    }),
  );
  const preparations: Promise<void>[] = [];
  const view = render(
    <div
      onPasteCapture={(event) => {
        const files = consumeComposerFilePaste(event);
        if (files.length === 0) return;
        preparations.push(result.current.ingestFiles(files));
      }}
    >
      <ComposerMentionInput
        ariaLabel="Paste files"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        attachmentDrop={{ kind: 'host' }}
      />
    </div>,
  );
  const target = view.getByRole('textbox', { name: 'Paste files' });
  fireEvent.paste(target, { clipboardData: makeFilesDataTransfer([file]) });
  fireEvent.paste(target, { clipboardData: makeFilesDataTransfer([file]) });
  await act(() => Promise.all(preparations));
  expect(result.current.pendingAttachments).toHaveLength(1);
  const part = result.current.pendingAttachments[0];
  if (part?.kind !== 'image' || part.path === undefined) throw new Error('No original path');
  expect(part.sizeBytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  expect(digest(readFileSync(part.path))).toBe(digest(bytes));
  const draftId = result.current.takeDraftId();
  const frame = await createThread(draftId, result.current.pendingAttachments);
  expect(frame.attachments).toEqual(result.current.pendingAttachments);
  expect(frame.attachmentDraftId).toBe(draftId);
  act(() => result.current.clear());
  expect(existsSync(part.path)).toBe(true);
  const folder = await desktop.chatAttachments?.dispatch({
    kind: 'create',
    threadId: info.threadId,
  });
  expect(folder).toMatchObject({ ok: true, kind: 'create', draftId });
  expect(digest(readFileSync(part.path))).toBe(digest(bytes));
});

test('an empty Desktop launch allocates and associates its own folder before later attachments', async () => {
  const frame = await createThread();
  expect(frame.attachmentDraftId).toMatch(/^[0-9a-f-]{36}$/);
  const folder = await desktop.chatAttachments?.dispatch({
    kind: 'create',
    threadId: info.threadId,
  });
  expect(folder).toMatchObject({ ok: true, kind: 'create', draftId: frame.attachmentDraftId });
  const { result } = renderHook(() =>
    useComposerAttachments({
      threadId: info.threadId,
      absPathOf: desktop.getPathForFile,
      onError: () => {},
    }),
  );
  await act(() =>
    result.current.ingestFiles([
      new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' }),
    ]),
  );
  const part = result.current.pendingAttachments[0];
  if (part?.kind !== 'path') throw new Error('No file path');
  expect(part.path).toContain(`/uploads/${frame.attachmentDraftId}/`);
  expect([...readFileSync(part.path)]).toEqual([0, 255]);
});

test('discard during a staging reply cannot repopulate the draft or replace a newer folder identity', async () => {
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('No staging bridge');
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  let firstStage = true;
  desktop.chatAttachments = {
    dispatch: async (request) => {
      const result = await bridge.dispatch(request);
      if (request.kind === 'stage' && firstStage) {
        firstStage = false;
        await held;
      }
      return result;
    },
  };
  const { result } = renderHook(() =>
    useComposerAttachments({ absPathOf: desktop.getPathForFile, onError: () => {} }),
  );
  let old: Promise<void> | undefined;
  act(() => {
    old = result.current.ingestFiles([
      new File([new Uint8Array([0])], 'old.pdf', { type: 'application/pdf' }),
    ]);
  });
  await waitFor(() => expect(firstStage).toBe(false));
  act(() => result.current.clear());
  await act(() =>
    result.current.ingestFiles([
      new File([new Uint8Array([1, 0])], 'new.pdf', { type: 'application/pdf' }),
    ]),
  );
  const draftId = result.current.takeDraftId();
  await act(async () => {
    release();
    await old;
  });
  expect(result.current.pendingAttachments).toHaveLength(1);
  expect(result.current.pendingAttachments[0]).toMatchObject({ kind: 'path', name: 'new.pdf' });
  expect(result.current.takeDraftId()).toBe(draftId);
});

test('a real staging refusal keeps other path-backed files and logs no attachment name', async () => {
  const outside = join(home, 'outside');
  mkdirSync(outside);
  const keptPath = join(outside, 'kept.pdf');
  writeFileSync(keptPath, new Uint8Array([0, 255]));
  desktop.getPathForFile = (file) => join(outside, file.name);
  const messages: string[] = [];
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { result } = renderHook(() =>
    useComposerAttachments({
      absPathOf: desktop.getPathForFile,
      onError: (message) => messages.push(message),
    }),
  );
  await act(() =>
    result.current.ingestFiles([
      new File([new Uint8Array([0, 255])], 'nonce-private.pdf', { type: 'application/pdf' }),
      new File([new Uint8Array([0, 255])], 'kept.pdf', { type: 'application/pdf' }),
    ]),
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]).toBe("Couldn't read nonce-private.pdf.");
  expect(result.current.pendingAttachments).toHaveLength(1);
  const kept = result.current.pendingAttachments[0];
  if (kept?.kind !== 'path') throw new Error('No staged path');
  expect(kept).toMatchObject({ name: 'kept.pdf', attachmentKind: 'file', sizeBytes: 2 });
  expectStagedCopy(kept.path, new Uint8Array([0, 255]), 'kept.pdf');
  expect([...readFileSync(kept.path)]).toEqual([0, 255]);
  expect(log.mock.calls).toHaveLength(1);
  expect(JSON.stringify(log.mock.calls)).not.toContain('nonce-private');
});

test('an actual thread rejection exposes its outcome without logging an attachment name or path', async () => {
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const nonce = 'private-nonce-attachment.pdf';
  const path = `/Downloads/${nonce}`;
  const launched = launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    prompt: 'Read the attachment',
    attachments: [{ kind: 'path', path, name: nonce, attachmentKind: 'file', sizeBytes: 10 }],
  });
  await waitFor(() =>
    expect(Socket.current.sent.some((raw) => parseThreadClientFrame(raw)?.op === 'create')).toBe(
      true,
    ),
  );
  const frame = Socket.current.sent
    .map(parseThreadClientFrame)
    .find((frame) => frame?.op === 'create');
  if (frame?.op !== 'create') throw new Error('No create frame');
  expect(frame.attachments?.[0]).toMatchObject({ path });
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      reqId: frame.reqId,
      code: 'create-failed',
      message: `Cannot read ${path}`,
    }),
  );
  expect(await launched).toBe('failed');
  expect(logs).toHaveBeenCalledWith('[agent-threads] launch failed', {
    kind: 'thread-launch-failed',
  });
  expect(JSON.stringify(logs.mock.calls)).not.toContain(nonce);
});

test('pathless non-image paste stages its original bytes and exposes a real staging failure', async () => {
  const errors: string[] = [];
  const { result } = renderHook(() =>
    useComposerAttachments({
      absPathOf: desktop.getPathForFile,
      onError: (message) => {
        errors.push(message);
      },
    }),
  );
  const preparations: Promise<void>[] = [];
  const view = render(
    <div
      onPasteCapture={(event) => {
        const files = consumeComposerFilePaste(event);
        if (files.length === 0) return;
        preparations.push(result.current.ingestFiles(files));
      }}
    >
      <ComposerMentionInput
        ariaLabel="Paste files"
        onEmptyChange={() => {}}
        onSubmit={() => {}}
        attachmentDrop={{ kind: 'host' }}
      />
    </div>,
  );
  const target = view.getByRole('textbox');
  const file = new File([new Uint8Array([0, 255, 17])], 'paste.pdf', { type: 'application/pdf' });
  fireEvent.paste(target, { clipboardData: makeFilesDataTransfer([file]) });
  await act(() => Promise.all(preparations));
  expect(result.current.pendingAttachments).toHaveLength(1);
  const part = result.current.pendingAttachments[0];
  if (part?.kind !== 'path') throw new Error('No staged PDF');
  expect([...readFileSync(part.path)]).toEqual([0, 255, 17]);
  expect(errors).toEqual([]);
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const channelHome = openKnowledgeUserHomeDir(home);
  let channelPrepares = 0;
  releaseProbe = () => held.resolve();
  stagingProbe.beforeMkdir = async (path) => {
    if (path !== channelHome) return;
    channelPrepares += 1;
    if (channelPrepares === 2) {
      entered.resolve();
      await held.promise;
    }
  };
  act(() => result.current.clear());
  const root = join(openKnowledgeUserHomeDir(home), 'uploads');
  rmSync(root, { recursive: true, force: true });
  writeFileSync(root, 'not a directory');
  fireEvent.paste(target, { clipboardData: makeFilesDataTransfer([file]) });
  await act(() => Promise.all(preparations));
  expect(result.current.pendingAttachments).toEqual([]);
  expect(result.current.pendingUploads).toEqual([]);
  expect(errors).toEqual(["Couldn't save a copy of paste.pdf to attach it."]);
  await entered.promise;
  expect(channelPrepares).toBe(2);
  expect(requests.filter((request) => request.pending).map((request) => request.kind)).toEqual([
    'discard',
  ]);
});

test('the real Desktop existence probe keeps missing files refused and sends unreadable paths without logging names', async () => {
  const nonce = 'nonce-existence-private.pdf';
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, nonce), 'original');
  const keys = join(home, 'keys');
  mkdirSync(keys);
  const protectedPath = join(keys, 'deploy.pem');
  writeFileSync(protectedPath, 'x');
  desktop.getPathForFile = (file) => (file.name === nonce ? join(outside, nonce) : protectedPath);
  desktop.project = {
    checkTargetExists: async (request) =>
      checkTargetExists(request.projectPath, request.kind, request.path),
  } as OkDesktopBridge['project'];
  const logs = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { result } = renderHook(() =>
    useComposerAttachments({ absPathOf: desktop.getPathForFile, onError: () => {} }),
  );
  await act(() =>
    result.current.ingestFiles([
      new File(['original'], nonce, { type: 'application/pdf' }),
      new File(['x'], 'deploy.pem', { type: 'application/x-pem-file' }),
    ]),
  );
  const staged = result.current.pendingAttachments.find((part) => part.name === nonce);
  if (staged === undefined || !('path' in staged) || staged.path === undefined)
    throw new Error('No staged attachment');
  expectStagedCopy(staged.path, new TextEncoder().encode('original'), nonce);
  expect(readFileSync(staged.path, 'utf8')).toBe('original');
  expect(result.current.pendingAttachments).toMatchObject([
    { name: nonce },
    { name: 'deploy.pem', path: protectedPath },
  ]);
  rmSync(staged.path);
  renameSync(keys, join(home, 'keys-moved'));
  writeFileSync(keys, 'not a directory');
  let ready: readonly AttachmentPart[] | null = [];
  await act(async () => {
    ready = await result.current.prepareToSend();
  });
  expect(ready).toMatchObject([{ path: protectedPath }]);
  const chip = render(
    <PendingImageStrip
      testIdPrefix="existence"
      images={ready ?? []}
      uploads={[]}
      refused={result.current.refusedAttachments}
      onRemove={() => {}}
      onRemoveRefused={result.current.removeRefused}
    />,
  );
  expect(chip.getByRole('alert').textContent).toContain(nonce);
  expect(chip.getByRole('alert').textContent).toContain('Attach it again');
  expect(logs.mock.calls.length).toBeGreaterThan(0);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(nonce);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(home);
});

test('retained launch drafts stage later files in another folder and survive deletion of the first thread', async () => {
  const { result } = renderHook(() =>
    useComposerAttachments({
      onError: (message) => {
        throw new Error(message);
      },
    }),
  );
  await act(() =>
    result.current.ingestFiles([new File(['first'], 'first.txt', { type: 'text/plain' })]),
  );
  const firstParts = result.current.pendingAttachments;
  const firstId = result.current.takeDraftId();
  await createThread(firstId, firstParts);
  await act(() =>
    result.current.ingestFiles([new File(['later'], 'later.txt', { type: 'text/plain' })]),
  );
  const laterPart = result.current.pendingAttachments.find((part) => part.name === 'later.txt');
  const nextId = result.current.takeDraftId();
  expect(nextId).not.toBe(firstId);
  expect(laterPart).toMatchObject({ path: expect.stringContaining(`/${nextId}/`) });
  await act(async () => {
    await result.current.prepareToSend();
  });
  const parts = result.current.pendingAttachments;
  for (const part of parts)
    expect(part).toMatchObject({
      path: expect.stringContaining(`/${result.current.takeDraftId()}/`),
    });
  const launched = client.createThread({
    agent: { source: 'custom', id: 'echo' },
    attachmentDraftId: result.current.takeDraftId(),
    attachments: parts,
  });
  await waitFor(() =>
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
    ).toHaveLength(2),
  );
  const frame = Socket.current.sent
    .map(parseThreadClientFrame)
    .filter((frame) => frame?.op === 'create')
    .at(-1);
  if (frame?.op !== 'create') throw new Error('No second create');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'created',
      reqId: frame.reqId,
      info: { ...info, threadId: 'second-thread' },
    }),
  );
  await launched;
  await desktop.chatAttachments?.dispatch({ kind: 'delete-thread', threadId: info.threadId });
  for (const part of parts) {
    if (!('path' in part) || part.path === undefined) throw new Error('No staged path');
    expect(readFileSync(part.path, 'utf8')).toBe(part.name === 'first.txt' ? 'first' : 'later');
  }
});

test('a created receipt remains accepted during association failure and restart reconciliation does not deliver another prompt', async () => {
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('Missing attachment bridge');
  const draft = await bridge.dispatch({ kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('Missing draft');
  const dispatch = bridge.dispatch.bind(bridge);
  vi.spyOn(bridge, 'dispatch').mockImplementation((request) =>
    request.kind === 'associate'
      ? Promise.resolve({ ok: false, reason: 'storage-failed' })
      : dispatch(request),
  );
  await createThread(draft.draftId);
  expect(
    Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(1);
  client.setUrl(null);
  vi.mocked(bridge.dispatch).mockClear();
  const restarted = new AgentThreadClient();
  restarted.setUrl('ws://project/collab/thread');
  const persistedInfo = { ...info, attachmentDraftId: draft.draftId };
  restarted.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [persistedInfo] }));
  await waitFor(() =>
    expect(bridge.dispatch).toHaveBeenCalledWith({
      kind: 'associate',
      draftId: draft.draftId,
      threadId: info.threadId,
    }),
  );
  const launched = restarted.createThread({
    agent: { source: 'custom', id: 'echo' },
    prompt: 'after restart',
  });
  try {
    await waitFor(() =>
      expect(
        Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
      ).toHaveLength(1),
    );
    const frame = Socket.current.sent
      .map(parseThreadClientFrame)
      .find((frame) => frame?.op === 'create');
    if (frame?.op !== 'create') throw new Error('No frame');
    expect(frame.prompt).toBe('after restart');
    restarted.receiveServerFrame(
      JSON.stringify({
        op: 'created',
        reqId: frame.reqId,
        info: { ...info, threadId: 'after-restart' },
      }),
    );
    expect(await launched).toMatchObject({ threadId: 'after-restart' });
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt'),
    ).toHaveLength(0);
  } finally {
    restarted.setUrl(null);
  }
});

test('a retained attachment that cannot be copied to the next draft stays visibly refused without sending', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([new File(['original'], 'retained.txt', { type: 'text/plain' })]),
  );
  const id = result.current.takeDraftId();
  await createThread(id, result.current.pendingAttachments);
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('Missing attachment bridge');
  const dispatch = bridge.dispatch.bind(bridge);
  vi.spyOn(bridge, 'dispatch').mockImplementation((request) =>
    request.kind === 'stage'
      ? Promise.resolve({ ok: false, reason: 'storage-failed' })
      : dispatch(request),
  );
  await act(async () => {
    await expect(result.current.prepareToSend()).resolves.toBeNull();
  });
  expect(result.current.refusedAttachments).toMatchObject([
    { name: 'retained.txt', reason: "Couldn't save a copy of retained.txt to attach it." },
  ]);
  expect(result.current.pendingAttachments).toEqual([]);
  expect(
    Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(1);
});

test('an expired folder on the retained roster does not block a new Desktop thread', async () => {
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('Missing bridge');
  const draft = await bridge.dispatch({ kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('Missing draft');
  await createThread(draft.draftId);
  expect(await bridge.dispatch({ kind: 'delete-thread', threadId: info.threadId })).toMatchObject({
    ok: true,
  });
  const dispatch = vi.spyOn(bridge, 'dispatch');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [{ ...info, attachmentDraftId: draft.draftId }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  await waitFor(() =>
    expect(dispatch).toHaveBeenCalledWith({
      kind: 'associate',
      draftId: draft.draftId,
      threadId: info.threadId,
    }),
  );
  const launched = client
    .createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'A new chat' })
    .catch((error) => error);
  await waitFor(() =>
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
    ).toHaveLength(2),
  );
  const frame = Socket.current.sent
    .map(parseThreadClientFrame)
    .filter((frame) => frame?.op === 'create')
    .at(-1);
  if (frame?.op !== 'create') throw new Error('No new create');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'created',
      reqId: frame.reqId,
      info: { ...info, threadId: 'after-expiry' },
    }),
  );
  expect(await launched).toMatchObject({ threadId: 'after-expiry' });
});

test('a symlinked OK home still starts a Desktop chat and logs only a bounded folder reason', async () => {
  const relocated = realpathSync(mkdtempSync(join(tmpdir(), 'ok-relocated-home-')));
  symlinkSync(relocated, openKnowledgeUserHomeDir(home));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const onFailure = vi.fn();
    const launched = launchAgentThread({
      agent: { source: 'custom', id: 'echo' },
      prompt: 'A new chat',
      onFailure,
    });
    await waitFor(() =>
      expect(Socket.current.sent.some((raw) => parseThreadClientFrame(raw)?.op === 'create')).toBe(
        true,
      ),
    );
    const frame = Socket.current.sent
      .map(parseThreadClientFrame)
      .find((candidate) => candidate?.op === 'create');
    if (frame?.op !== 'create') throw new Error('No create frame');
    expect(frame).toMatchObject({ prompt: 'A new chat' });
    expect(frame.attachmentDraftId).toBeUndefined();
    client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame.reqId, info }));
    expect(await launched).toBe('started');
    expect(onFailure).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.any(String), { kind: 'unsafe-path' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(home);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(relocated);
  } finally {
    rmSync(relocated, { recursive: true, force: true });
  }
});

test('a launch whose staged folder vanished keeps the draft with the attachment reason', async () => {
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('Missing bridge');
  const draft = await bridge.dispatch({ kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('Missing draft');
  const staged = await bridge.dispatch({
    kind: 'stage',
    draftId: draft.draftId,
    name: 'swept.pdf',
    bytes: new Uint8Array([1, 2, 3]),
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('No staged file');
  rmSync(draft.directory, { recursive: true });
  const onFailure = vi.fn();
  const outcome = await launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    prompt: 'Read the attachment',
    attachments: [
      { kind: 'path', path: staged.path, name: 'swept.pdf', attachmentKind: 'file', sizeBytes: 3 },
    ],
    attachmentDraftId: draft.draftId,
    onFailure,
  });
  expect(outcome).toBe('failed');
  expect(onFailure).toHaveBeenCalledWith(
    'Attachments could not be prepared. Your draft was kept. Try again.',
    { kind: 'attachments-unavailable' },
  );
  expect(
    Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(0);
});

test('an accepted launch stays successful when Desktop association fails and unrelated work still launches', async () => {
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('Missing bridge');
  const dispatch = bridge.dispatch.bind(bridge);
  vi.spyOn(bridge, 'dispatch').mockImplementation((request) =>
    request.kind === 'associate'
      ? Promise.resolve({ ok: false, reason: 'storage-failed' })
      : dispatch(request),
  );
  const first = client.createThread({
    agent: { source: 'custom', id: 'echo' },
    prompt: 'first task',
  });
  const result = first.then(
    (value) => value,
    (error: unknown) => error,
  );
  await waitFor(() =>
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((f) => f?.op === 'create'),
    ).toHaveLength(1),
  );
  const frame = Socket.current.sent.map(parseThreadClientFrame).find((f) => f?.op === 'create');
  if (frame?.op !== 'create') throw new Error('No frame');
  const accepted = { ...info, attachmentDraftId: frame.attachmentDraftId };
  client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame.reqId, info: accepted }));
  expect(await result).toMatchObject({ threadId: info.threadId });
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [accepted] }));
  const second = client.createThread({
    agent: { source: 'custom', id: 'another-agent' },
    prompt: 'second task',
  });
  const secondResult = second.then(
    (value) => value,
    (error: unknown) => error,
  );
  await waitFor(() =>
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((f) => f?.op === 'create'),
    ).toHaveLength(2),
  );
  const secondFrame = Socket.current.sent
    .map(parseThreadClientFrame)
    .filter((f) => f?.op === 'create')
    .at(-1);
  if (secondFrame?.op !== 'create') throw new Error('No second frame');
  expect(secondFrame).toMatchObject({ agent: { id: 'another-agent' }, prompt: 'second task' });
  client.receiveServerFrame(
    JSON.stringify({
      op: 'created',
      reqId: secondFrame.reqId,
      info: { ...info, threadId: 'second-thread' },
    }),
  );
  expect(await secondResult).toMatchObject({ threadId: 'second-thread' });
});

test('an ingest awaiting bytes cannot add an unsent file to the submitted directory', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([new File(['first'], 'first.txt', { type: 'text/plain' })]),
  );
  const later = new File(['later'], 'later.pdf', { type: 'application/pdf' });
  const { promise: bytesReady, resolve: release } = Promise.withResolvers<ArrayBuffer>();
  Object.defineProperty(later, 'arrayBuffer', { value: () => bytesReady });
  let ingest: Promise<void> | undefined;
  act(() => {
    ingest = result.current.ingestFiles([later]);
  });
  await waitFor(() => expect(release).toBeDefined());
  let sent: readonly AttachmentPart[] | null = null;
  await act(async () => {
    sent = await result.current.prepareToSend();
  });
  const frame = await createThread(result.current.takeDraftId(), sent ?? undefined);
  const part = frame.attachments?.[0];
  if (part === undefined || !('path' in part) || part.path === undefined)
    throw new Error('No sent path');
  await act(async () => {
    release(new TextEncoder().encode('later').buffer);
    await ingest;
  });
  expect(frame.attachments?.map((p) => p.name)).toEqual(['first.txt']);
  const granted = join(uploadsFolder(), String(frame.attachmentDraftId));
  expect(draftFolderOf(part.path)).toBe(granted);
  expect(stagedContents(granted)).toEqual(['first']);
  expect(readFileSync(part.path, 'utf8')).toBe('first');
  const laterPart = result.current.pendingAttachments.find((p) => p.name === 'later.pdf');
  expect(laterPart).toBeDefined();
  if (laterPart === undefined || !('path' in laterPart) || laterPart.path === undefined)
    throw new Error('No later path');
  expect(draftFolderOf(laterPart.path)).not.toBe(granted);
  expect(readFileSync(laterPart.path, 'utf8')).toBe('later');
});

test('a refused image preview cannot finish its staging write in the submitted directory', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([new File(['first'], 'first.pdf', { type: 'application/pdf' })]),
  );
  const image = new File(['image'], 'shot.png', { type: 'image/png' });
  const { promise: bytesReady, resolve: release } = Promise.withResolvers<ArrayBuffer>();
  let reads = 0;
  Object.defineProperty(image, 'arrayBuffer', {
    value: () => {
      reads += 1;
      return bytesReady;
    },
  });
  const preview = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
    this: FileReader,
  ) {
    setImmediate(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>));
  });
  try {
    await act(() => result.current.ingestFiles([image]));
    expect(reads).toBeGreaterThan(0);
    expect(result.current.pendingAttachments.map((part) => part.name)).toEqual(['first.pdf']);
    let sent: readonly AttachmentPart[] | null = null;
    await act(async () => {
      sent = await result.current.prepareToSend();
    });
    const frame = await createThread(result.current.takeDraftId(), sent ?? undefined);
    const part = frame.attachments?.[0];
    if (part === undefined || !('path' in part) || part.path === undefined)
      throw new Error('No sent path');
    const sentBeforeRelease = requests.length;
    await act(async () => {
      release(new TextEncoder().encode('image').buffer);
      await vi.waitFor(() =>
        expect(requests.slice(sentBeforeRelease).map((request) => request.kind)).toContain('stage'),
      );
      await Promise.all(requests.slice(sentBeforeRelease).map((request) => request.operation));
    });
    expect(frame.attachments?.map((p) => p.name)).toEqual(['first.pdf']);
    const granted = join(uploadsFolder(), String(frame.attachmentDraftId));
    expect(draftFolderOf(part.path)).toBe(granted);
    expect(stagedContents(granted)).toEqual(['first']);
    expect(readFileSync(part.path, 'utf8')).toBe('first');
  } finally {
    preview.mockRestore();
  }
});

test('an ingest awaiting text embedding cannot add an unsent file to the submitted directory', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([new File(['first'], 'first.txt', { type: 'text/plain' })]),
  );
  const later = new File(['later'], 'later.pdf', { type: 'application/pdf' });
  const { promise: bytesReady, resolve: release } = Promise.withResolvers<ArrayBuffer>();
  let reads = 0;
  Object.defineProperty(later, 'arrayBuffer', {
    value: () =>
      ++reads === 1 ? Promise.resolve(new TextEncoder().encode('later').buffer) : bytesReady,
  });
  let ingest: Promise<void> | undefined;
  act(() => {
    ingest = result.current.ingestFiles([later]);
  });
  await waitFor(() => expect(reads).toBe(2));
  let sent: readonly AttachmentPart[] | null = null;
  await act(async () => {
    sent = await result.current.prepareToSend();
  });
  const frame = await createThread(result.current.takeDraftId(), sent ?? undefined);
  const part = frame.attachments?.[0];
  if (part === undefined || !('path' in part) || part.path === undefined)
    throw new Error('No sent path');
  await act(async () => {
    release(new TextEncoder().encode('later').buffer);
    await ingest;
  });
  expect(frame.attachments?.map((p) => p.name)).toEqual(['first.txt']);
  const granted = join(uploadsFolder(), String(frame.attachmentDraftId));
  expect(draftFolderOf(part.path)).toBe(granted);
  expect(stagedContents(granted)).toEqual(['first']);
  expect(readFileSync(part.path, 'utf8')).toBe('first');
  const laterPart = result.current.pendingAttachments.find((p) => p.name === 'later.pdf');
  expect(laterPart).toBeDefined();
  if (laterPart === undefined || !('path' in laterPart) || laterPart.path === undefined)
    throw new Error('No later path');
  expect(draftFolderOf(laterPart.path)).not.toBe(granted);
  expect(readFileSync(laterPart.path, 'utf8')).toBe('later');
});

test('removed staged files are collectible while the composer remains mounted', async () => {
  setFlagsFromString('--expose_gc');
  const collect: () => void = runInNewContext('gc');
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  async function attach() {
    const file = new File(['release me'], 'removed.pdf', { type: 'application/pdf' });
    await act(() => result.current.ingestFiles([file]));
    return new WeakRef(file);
  }
  const reference = await attach();
  expect(result.current.pendingAttachments).toHaveLength(1);
  act(() => result.current.removeAt(0));
  act(() => result.current.appendParts([]));
  await waitFor(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    collect();
    expect(reference.deref() === undefined).toBe(true);
  });
  expect(result.current.pendingAttachments).toHaveLength(0);
});

test('a locally refused create leaves never-sent files eligible for the draft sweep', async () => {
  let clock = Date.UTC(2026, 0, 1);
  const store = createChatAttachments({ home, now: () => clock, sources: attachmentSourcesHere });
  desktop.chatAttachments = { dispatch: (request) => store.dispatch('project', request) };
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('No draft');
  const staged = await store.dispatch('project', {
    kind: 'stage',
    draftId: draft.draftId,
    name: 'never-sent.pdf',
    bytes: new Uint8Array([1, 2, 3]),
  });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('No file');
  await expect(
    client.createThread({
      agent: { source: 'custom', id: 'echo' },
      prompt: 'x'.repeat(1024 * 1024),
      attachmentDraftId: draft.draftId,
    }),
  ).rejects.toThrow('Message too large');
  expect(
    Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(0);
  clock += 25 * 60 * 60 * 1000;
  await createChatAttachments({ home, now: () => clock, sources: attachmentSourcesHere }).sweep();
  expect(existsSync(staged.path)).toBe(false);
});

test('removed staged tiles are absent from the directory granted to a new thread', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([
      new File(['first'], 'first.pdf', { type: 'application/pdf' }),
      new File(['removed'], 'removed.pdf', { type: 'application/pdf' }),
    ]),
  );
  act(() => result.current.removeAt(1));
  let sent: readonly AttachmentPart[] | null = null;
  await act(async () => {
    sent = await result.current.prepareToSend();
  });
  const frame = await createThread(result.current.takeDraftId(), sent ?? undefined);
  const first = frame.attachments?.[0];
  if (first === undefined || !('path' in first) || first.path === undefined)
    throw new Error('No first path');
  expect(frame.attachments?.map((part) => part.name)).toEqual(['first.pdf']);
  const granted = join(uploadsFolder(), String(frame.attachmentDraftId));
  expect(draftFolderOf(first.path)).toBe(granted);
  expect(stagedContents(granted)).toEqual(['first']);
});

test.each(['legacy', 'identified'] as const)(
  'a locally refused retry preserves an earlier %s unresolved delivery hold',
  async (prior) => {
    let clock = Date.UTC(2026, 0, 1);
    const store = createChatAttachments({ home, now: () => clock, sources: attachmentSourcesHere });
    desktop.chatAttachments = { dispatch: (request) => store.dispatch('project', request) };
    const draft = await store.dispatch('project', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('No draft');
    const staged = await store.dispatch('project', {
      kind: 'stage',
      draftId: draft.draftId,
      name: 'unresolved.pdf',
      bytes: new Uint8Array([4, 5]),
    });
    if (!staged.ok || staged.kind !== 'stage') throw new Error('No file');
    expect(
      await store.dispatch('project', {
        kind: 'retain',
        draftId: draft.draftId,
        ...(prior === 'identified' ? { deliveryId: crypto.randomUUID() } : {}),
      }),
    ).toMatchObject({ ok: true });
    await expect(
      client.createThread({
        agent: { source: 'custom', id: 'echo' },
        prompt: 'x'.repeat(1024 * 1024),
        attachmentDraftId: draft.draftId,
      }),
    ).rejects.toThrow('Message too large');
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
    ).toHaveLength(0);
    expect(
      await store.dispatch('project', { kind: 'discard', draftId: draft.draftId }),
    ).toMatchObject({ ok: false, reason: 'not-allowed' });
    clock += 25 * 60 * 60 * 1000;
    await createChatAttachments({ home, now: () => clock, sources: attachmentSourcesHere }).sweep();
    expect([...readFileSync(staged.path)]).toEqual([4, 5]);
  },
);

test('removing a tile during a private copy cannot leave its bytes in the granted directory', async () => {
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles(
      ['first', 'removed', 'discarded'].map(
        (name) => new File([name], `${name}.pdf`, { type: 'application/pdf' }),
      ),
    ),
  );
  act(() => result.current.removeAt(2));
  const bridge = desktop.chatAttachments;
  if (bridge === undefined) throw new Error('No attachment bridge');
  const dispatch = bridge.dispatch.bind(bridge);
  let release: (() => void) | undefined;
  let held = false;
  vi.spyOn(bridge, 'dispatch').mockImplementation(async (request) => {
    const outcome = await dispatch(request);
    if (request.kind === 'stage' && request.name === 'first.pdf' && !held) {
      held = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      await promise;
    }
    return outcome;
  });
  const preparation = result.current.prepareSubmission();
  try {
    await waitFor(() => expect(release).toBeDefined());
    expect(
      Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
    ).toHaveLength(0);
    act(() => result.current.removeAt(1));
    await act(async () => {
      release?.();
      await preparation;
    });
    const submitted = await preparation;
    if (submitted === null) throw new Error('No submission');
    const frame = await createThread(submitted.attachmentDraftId, submitted.attachments);
    const first = frame.attachments?.[0];
    if (first === undefined || !('path' in first) || first.path === undefined)
      throw new Error('No first path');
    const granted = join(uploadsFolder(), String(frame.attachmentDraftId));
    expect(draftFolderOf(first.path)).toBe(granted);
    expect(frame.attachments?.map((part) => part.name)).toEqual(['first.pdf']);
    expect(stagedContents(granted)).toEqual(['first']);
  } finally {
    release?.();
    await preparation;
  }
});

test.each(['refused', 'refused-then-ready', 'accepted'] as const)(
  '%s staging publication grants only the prepared attachments',
  async (mode) => {
    let obstruct: (() => void) | undefined;
    const store = createChatAttachments({
      home,
      now: () => {
        obstruct?.();
        return Date.UTC(2026, 0, 1);
      },
      sources: attachmentSourcesHere,
    });
    desktop.chatAttachments = { dispatch: (request) => store.dispatch('project', request) };
    const errors: string[] = [];
    const { result } = renderHook(() =>
      useComposerAttachments({ onError: (message) => errors.push(message) }),
    );
    await act(() =>
      result.current.ingestFiles([new File(['first'], 'first.pdf', { type: 'application/pdf' })]),
    );
    const first = result.current.pendingAttachments[0];
    if (first === undefined || !('path' in first) || first.path === undefined)
      throw new Error('No first staged path');
    const folder = draftFolderOf(first.path);
    const record = join(folder, '.record.json');
    const savedRecord = join(home, 'saved-record');
    let blocked = false;
    obstruct = () => {
      if (mode !== 'accepted' && !blocked) {
        renameSync(record, savedRecord);
        mkdirSync(record);
        blocked = true;
      }
    };
    try {
      await act(() =>
        result.current.ingestFiles([
          new File(['private second'], 'second.pdf', { type: 'application/pdf' }),
        ]),
      );
    } finally {
      obstruct = undefined;
      if (blocked) {
        rmSync(record, { recursive: true });
        renameSync(savedRecord, record);
      }
    }
    expect(blocked).toBe(mode !== 'accepted');
    expect(stagedContents(folder)).toEqual(['first', 'private second']);
    expect(result.current.refusedAttachments.map((part) => part.name)).toEqual(
      mode === 'accepted' ? [] : ['second.pdf'],
    );
    if (mode === 'refused-then-ready')
      await act(() =>
        result.current.ingestFiles([new File(['later'], 'later.pdf', { type: 'application/pdf' })]),
      );
    let prepared: Awaited<ReturnType<typeof result.current.prepareSubmission>> = null;
    await act(async () => {
      prepared = await result.current.prepareSubmission();
    });
    if (prepared === null || prepared.attachmentDraftId === undefined)
      throw new Error('No prepared submission');
    const expectedNames =
      mode === 'accepted'
        ? ['first.pdf', 'second.pdf']
        : mode === 'refused-then-ready'
          ? ['first.pdf', 'later.pdf']
          : ['first.pdf'];
    expect(prepared.attachments.map((part) => part.name)).toEqual(expectedNames);
    const directory = join(uploadsFolder(), prepared.attachmentDraftId);
    for (const part of prepared.attachments) {
      if (!('path' in part) || part.path === undefined) throw new Error('No prepared file');
      expect(draftFolderOf(part.path)).toBe(directory);
      expect(readFileSync(part.path, 'utf8')).toBe(
        part.name === 'first.pdf'
          ? 'first'
          : part.name === 'later.pdf'
            ? 'later'
            : 'private second',
      );
    }
    expect(stagedContents(directory)).toEqual(
      mode === 'accepted'
        ? ['first', 'private second']
        : mode === 'refused-then-ready'
          ? ['first', 'later']
          : ['first'],
    );
    expect(result.current.refusedAttachments.map((part) => part.name)).toEqual(
      mode === 'accepted' ? [] : ['second.pdf'],
    );
    expect(errors.length > 0).toBe(mode !== 'accepted');
  },
);

test('an unreadable backing file is refused during private preparation without losing other files', async () => {
  const source = join(home, 'source.pdf');
  writeFileSync(source, 'original');
  const file = new NativeFile([await openAsBlob(source)], 'source.pdf', {
    type: 'application/pdf',
  });
  const { result } = renderHook(() => useComposerAttachments({ onError: () => {} }));
  await act(() =>
    result.current.ingestFiles([
      new File(['healthy'], 'healthy.pdf', { type: 'application/pdf' }),
      file as unknown as File,
    ]),
  );
  expect(result.current.pendingAttachments.map((part) => part.name)).toEqual([
    'healthy.pdf',
    'source.pdf',
  ]);
  let first: Awaited<ReturnType<typeof result.current.prepareSubmission>> = null;
  await act(async () => {
    first = await result.current.prepareSubmission();
  });
  if (first === null) throw new Error('No first prepared submission');
  const paths = first.attachments.map((part) => {
    if (!('path' in part) || part.path === undefined) throw new Error('No prepared path');
    return part.path;
  });
  expect(paths.map((path) => readFileSync(path, 'utf8'))).toEqual(['healthy', 'original']);
  unlinkSync(source);
  await act(async () => {
    await expect(result.current.prepareSubmission()).resolves.toBeNull();
  });
  expect(result.current.refusedAttachments).toMatchObject([
    { name: 'source.pdf', reason: "Couldn't read source.pdf." },
  ]);
  expect(result.current.pendingAttachments.map((part) => part.name)).toEqual(['healthy.pdf']);
  expect(paths.map((path) => readFileSync(path, 'utf8'))).toEqual(['healthy', 'original']);
  expect(
    Socket.current.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toEqual([]);
});
