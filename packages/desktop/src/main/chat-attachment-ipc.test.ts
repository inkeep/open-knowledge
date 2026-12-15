import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMain, IpcMainInvokeEvent, IpcRenderer } from 'electron';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createChatAttachmentBridge } from '../preload/chat-attachment-bridge.ts';
import { createInvoker } from '../shared/ipc-invoke.ts';
import { registerChatAttachmentIpc } from './chat-attachment-ipc.ts';
import { attachmentSourcesHere } from './chat-attachment-source.ts';
import { createChatAttachments } from './chat-attachments.ts';

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-chat-ipc-')));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function bridgeRig() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  let brain: string | null = 'cloud:project-a';
  const event = { sender: { id: 8 } } as unknown as IpcMainInvokeEvent;
  const ipc = {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
  } as unknown as IpcMain;
  registerChatAttachmentIpc({
    ipc,
    attachments: createChatAttachments({ home, sources: attachmentSourcesHere }),
    brainForSender: () => brain,
  });
  const renderer = {
    invoke: async (channel: string, ...args: unknown[]) => {
      const handle = handlers.get(channel);
      if (handle === undefined) throw new Error('missing handler');
      return structuredClone(await handle(event, ...structuredClone(args)));
    },
  } as unknown as IpcRenderer;
  return {
    bridge: createChatAttachmentBridge(createInvoker(renderer)),
    setProject: (value: string | null) => {
      brain = value;
    },
  };
}

test('the preload payload stages exact bytes through the registered main handler', async () => {
  const { bridge, setProject: setBrain } = bridgeRig();
  const draft = await bridge.dispatch({ kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const bytes = new Uint8Array([0, 255, 2, 5]);
  const staged = await bridge.dispatch({
    kind: 'stage',
    draftId: draft.draftId,
    name: 'paste.png',
    bytes,
  });
  expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 4 });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('stage failed');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  setBrain('local:another-project');
  expect(await bridge.dispatch({ kind: 'discard', draftId: draft.draftId })).toEqual({
    ok: false,
    reason: 'not-allowed',
  });
  setBrain(null);
  expect(await bridge.dispatch({ kind: 'create' })).toEqual({ ok: false, reason: 'not-allowed' });
  setBrain('cloud:project-a');
  expect(
    await bridge.dispatch({ kind: 'associate', draftId: draft.draftId, threadId: 't1' }),
  ).toEqual({ ok: true, kind: 'associate', directory: draft.directory });
  expect(await bridge.dispatch({ kind: 'delete-thread', threadId: 't1' })).toEqual({
    ok: true,
    kind: 'delete-thread',
  });
  expect(() => readFileSync(staged.path)).toThrow();
});

test('the preload payload stages a file by its path through the registered main handler', async () => {
  const { bridge } = bridgeRig();
  const draft = await bridge.dispatch({ kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const source = join(home, 'dropped.pdf');
  const bytes = new Uint8Array([37, 80, 68, 70]);
  writeFileSync(source, bytes);
  const staged = await bridge.dispatch({
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 4, reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('stage failed');
  expect(staged.path.startsWith(draft.directory)).toBe(true);
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
});
