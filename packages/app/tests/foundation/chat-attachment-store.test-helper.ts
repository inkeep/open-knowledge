import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrowserCommand } from 'vitest/node';

type StageRequest = Extract<ChatAttachmentRequest, { kind: 'stage' }>;

export type WireChatAttachmentRequest =
  | Exclude<ChatAttachmentRequest, { kind: 'stage' }>
  | (Omit<StageRequest, 'bytes'> & { readonly bytes: readonly number[] });

export interface OpenedChatAttachmentStore {
  readonly home: string;
  readonly uploads: string;
  readonly separator: string;
}

export interface DraftContents {
  readonly names: readonly string[];
  readonly files: readonly (readonly number[])[];
}

type StoreRequest =
  | { kind: 'open' }
  | { kind: 'dispatch'; request: WireChatAttachmentRequest }
  | { kind: 'write'; name: string; text: string }
  | { kind: 'draft-contents'; draftId: string }
  | { kind: 'block-uploads' }
  | { kind: 'unblock-uploads' }
  | { kind: 'close' };

declare module 'vitest/browser' {
  interface BrowserCommands {
    chatAttachmentStore: {
      (request: { kind: 'open' }): Promise<OpenedChatAttachmentStore>;
      (request: {
        kind: 'dispatch';
        request: WireChatAttachmentRequest;
      }): Promise<ChatAttachmentResult>;
      (request: { kind: 'write'; name: string; text: string }): Promise<string>;
      (request: { kind: 'draft-contents'; draftId: string }): Promise<DraftContents>;
      (request: { kind: 'block-uploads' | 'unblock-uploads' | 'close' }): Promise<void>;
    };
  }
}

const RECORD_FILE = '.record.json';

function fromWire(request: WireChatAttachmentRequest): ChatAttachmentRequest {
  if (request.kind !== 'stage') return request;
  return { ...request, bytes: new Uint8Array(request.bytes) };
}

type DispatchToStore = (request: ChatAttachmentRequest) => Promise<ChatAttachmentResult>;

interface ChatAttachmentStoreSeams {
  readonly createDispatch?: (home: string) => Promise<DispatchToStore>;
  readonly removeHome?: (home: string) => Promise<void>;
}

async function desktopStoreDispatch(home: string): Promise<DispatchToStore> {
  const [{ createChatAttachments }, { attachmentSourcesHere }] = await Promise.all([
    import('../../../desktop/src/main/chat-attachments.ts'),
    import('../../../desktop/src/main/chat-attachment-source.ts'),
  ]);
  const store = createChatAttachments({ home, sources: attachmentSourcesHere });
  return (request) => store.dispatch('project', request);
}

function removeRecursively(home: string): Promise<void> {
  return rm(home, { recursive: true, force: true });
}

export async function openChatAttachmentStore({
  createDispatch = desktopStoreDispatch,
  removeHome = removeRecursively,
}: ChatAttachmentStoreSeams = {}) {
  const { openKnowledgeUserHomeDir } = await import('@inkeep/openknowledge-core/server');
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-chat-attachment-store-')));
  const uploads = join(openKnowledgeUserHomeDir(home), 'uploads');
  const saved = `${uploads}-saved`;
  const dispatchToStore = await createDispatch(home);
  const accepted = new Set<Promise<ChatAttachmentResult>>();
  let closing: Promise<void> | undefined;
  let blocked = false;
  async function unblock(): Promise<void> {
    if (!blocked) return;
    await rm(uploads, { force: true });
    await rename(saved, uploads);
    blocked = false;
  }
  return {
    opened: { home, uploads, separator: sep } satisfies OpenedChatAttachmentStore,
    dispatch(request: WireChatAttachmentRequest): Promise<ChatAttachmentResult> {
      if (closing !== undefined) {
        return Promise.reject(new Error('The chat attachment store is closing'));
      }
      const work = dispatchToStore(fromWire(request));
      accepted.add(work);
      const settle = () => accepted.delete(work);
      work.then(settle, settle);
      return work;
    },
    async write(name: string, text: string): Promise<string> {
      if (basename(name) !== name) throw new Error(`${name} must be a plain file name`);
      const path = join(home, name);
      await writeFile(path, text);
      return path;
    },
    async draftContents(draftId: string): Promise<DraftContents> {
      if (basename(draftId) !== draftId) throw new Error(`${draftId} must be a plain draft id`);
      const directory = join(uploads, draftId);
      const names = (await readdir(directory)).filter((name) => name !== RECORD_FILE);
      const entries = await readdir(directory, { recursive: true, withFileTypes: true });
      const files = await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name !== RECORD_FILE)
          .map(async (entry) => [...(await readFile(join(entry.parentPath, entry.name)))]),
      );
      return { names, files };
    },
    async block(): Promise<void> {
      await rename(uploads, saved);
      await writeFile(uploads, 'blocks allocation');
      blocked = true;
    },
    unblock,
    close(): Promise<void> {
      closing ??= (async () => {
        await Promise.allSettled(accepted);
        await unblock();
        await removeHome(home);
      })();
      return closing;
    },
  };
}

type OpenStore = Awaited<ReturnType<typeof openChatAttachmentStore>>;

const stores = new Map<string, OpenStore>();

function storeFor(sessionId: string): OpenStore {
  const store = stores.get(sessionId);
  if (store === undefined) throw new Error('The chat attachment store is not open');
  return store;
}

export const chatAttachmentStore: BrowserCommand<[StoreRequest]> = async (
  { project: brain, sessionId },
  request,
) => {
  switch (request.kind) {
    case 'open': {
      await stores.get(sessionId)?.close();
      const store = await openChatAttachmentStore();
      stores.set(sessionId, store);
      brain.vitest.onClose(() => store.close());
      return store.opened;
    }
    case 'dispatch':
      return storeFor(sessionId).dispatch(request.request);
    case 'write':
      return storeFor(sessionId).write(request.name, request.text);
    case 'draft-contents':
      return storeFor(sessionId).draftContents(request.draftId);
    case 'block-uploads':
      return storeFor(sessionId).block();
    case 'unblock-uploads':
      return storeFor(sessionId).unblock();
    case 'close': {
      const store = stores.get(sessionId);
      stores.delete(sessionId);
      await store?.close();
    }
  }
};
