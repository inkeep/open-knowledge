import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { registerChatAttachmentIpc } from '../../../../desktop/src/main/chat-attachment-ipc.ts';
import { attachmentSourcesHere } from '../../../../desktop/src/main/chat-attachment-source.ts';
import { createChatAttachments } from '../../../../desktop/src/main/chat-attachments.ts';
import { createChatAttachmentBridge } from '../../../../desktop/src/preload/chat-attachment-bridge.ts';
import { createInvoker } from '../../../../desktop/src/shared/ipc-invoke.ts';
import { AgentThreadClient } from './thread-client';

type IpcMain = Parameters<typeof registerChatAttachmentIpc>[0]['ipc'];
type IpcMainInvokeEvent = Parameters<
  Parameters<typeof registerChatAttachmentIpc>[0]['brainForSender']
>[0];
type IpcRenderer = Parameters<typeof createInvoker>[0];

let home: string;
let client: AgentThreadClient;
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
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {}
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-thread-chat-')));
  vi.stubGlobal('WebSocket', Socket);
  client = new AgentThreadClient();
});
afterEach(() => {
  client.setUrl(null);
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

async function stagedThread() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const event = {} as IpcMainInvokeEvent;
  const ipc = {
    handle: (key: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
      handlers.set(key, fn),
  } as unknown as IpcMain;
  registerChatAttachmentIpc({
    ipc,
    attachments: createChatAttachments({ home, sources: attachmentSourcesHere }),
    brainForSender: () => 'local:project',
  });
  const renderer = {
    invoke: async (key: string, ...args: unknown[]) => {
      const fn = handlers.get(key);
      if (fn === undefined) throw new Error('missing handler');
      return structuredClone(await fn(event, ...structuredClone(args)));
    },
  } as unknown as IpcRenderer;
  const bridge = createChatAttachmentBridge(createInvoker(renderer));
  vi.stubGlobal('window', { okDesktop: { chatAttachments: bridge } });
  const draft = await bridge.dispatch({ kind: 'create', threadId: 't1' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('no thread folder');
  const file = await bridge.dispatch({
    kind: 'stage',
    draftId: draft.draftId,
    name: 'screenshot.png',
    bytes: new Uint8Array([1]),
  });
  if (!file.ok || file.kind !== 'stage') throw new Error('no staged file');
  client.setUrl('ws://project/collab/thread');
  const info: ThreadInfo = {
    threadId: 't1',
    agent: { id: 'test', name: 'Test', source: 'custom' },
    lastSeq: -1,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    title: 'Thread',
  };
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  return { path: file.path, info };
}

test('confirmed Desktop thread deletion cleans the staged file through preload and main', async () => {
  const file = await stagedThread();
  client.deleteThread('t1');
  expect(Socket.current.sent.map((raw) => JSON.parse(raw))).toContainEqual({
    op: 'delete',
    threadId: 't1',
  });
  expect(existsSync(file.path)).toBe(true);
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await expect.poll(() => existsSync(file.path)).toBe(false);
});

test('a refused deletion or a brain retarget cannot erase another live thread attachment', async () => {
  const file = await stagedThread();
  client.deleteThread('t1');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [file.info] }));
  expect(existsSync(file.path)).toBe(true);
  client.setUrl('ws://another-project/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(existsSync(file.path)).toBe(true);
});
