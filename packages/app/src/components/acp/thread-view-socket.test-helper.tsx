import type {
  AttachmentPart,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient, useAgentThread } from '@/lib/acp/thread-client';
import { stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import { i18n } from '@/lib/i18n';
import { ThreadView } from './ThreadView';

const sent: string[] = [];
let query: QueryClient | null = null;

class Socket {
  static OPEN = 1;
  static opensAtOnce = true;
  static latest: Socket | null = null;
  readyState = Socket.opensAtOnce ? 1 : 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor() {
    Socket.latest = this;
  }
  send(raw: string): void {
    if (this.readyState !== 1) throw new Error('the socket is not open');
    sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}

export function dropThreadSocket(code = 1006): Promise<void> {
  return act(async () => {
    Socket.opensAtOnce = false;
    const socket = Socket.latest;
    if (socket === null) throw new Error('no socket to drop');
    socket.readyState = 3;
    socket.onclose?.({ code });
  });
}

export function openThreadSocket(): Promise<void> {
  return act(async () => {
    const socket = Socket.latest;
    if (socket === null || socket.readyState !== 0) throw new Error('no socket is connecting');
    socket.readyState = 1;
    socket.onopen?.();
  });
}

export function resetThreadView(): void {
  vi.useRealTimers();
  cleanup();
  shown = null;
  query?.clear();
  query = null;
  sent.length = 0;
  getAgentThreadClient().setUrl(null);
  Socket.opensAtOnce = true;
  Socket.latest = null;
  vi.unstubAllGlobals();
}

function LiveThread({ threadId, active }: { threadId: string; active: boolean }) {
  const state = useAgentThread(threadId);
  return state === null ? null : <ThreadView info={state.info} active={active} />;
}

export function echoThread(overrides: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: `thread-${crypto.randomUUID()}`,
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    ...overrides,
  };
}

export function connectThreads(threads: ThreadInfo[]): void {
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://thread-view/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads }));
}

export type ThreadHost = (tree: ReactNode) => ReactNode;

const bare: ThreadHost = (tree) => tree;

let shown: {
  readonly rerender: (ui: ReactNode) => void;
  readonly client: QueryClient;
  readonly host: ThreadHost;
} | null = null;

export interface ThreadFrame {
  readonly height: number;
  readonly width: number;
}

function threadTree(
  threadId: string,
  active: boolean,
  client: QueryClient,
  host: ThreadHost,
  frame?: ThreadFrame,
): ReactNode {
  return host(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <div
            className={
              frame === undefined ? 'h-[40rem] w-[40rem]' : 'flex flex-col overflow-hidden'
            }
            style={frame === undefined ? undefined : { height: frame.height, width: frame.width }}
            hidden={!active}
          >
            <LiveThread threadId={threadId} active={active} />
          </div>
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

export function renderThread(
  threadId: string,
  active = true,
  host: ThreadHost = bare,
  frame?: ThreadFrame,
): void {
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(threadTree(threadId, active, query, host, frame));
  shown = { rerender, client: query, host };
}

export function showThread(threadId: string, active: boolean): void {
  if (shown === null) throw new Error('no thread view is mounted');
  shown.rerender(threadTree(threadId, active, shown.client, shown.host));
}

export function mountThread(
  info: ThreadInfo,
  events: ThreadEvent[] = [],
  active = true,
  host: ThreadHost = bare,
): void {
  connectThreads([info]);
  const client = getAgentThreadClient();
  if (info.archived === true) {
    client.openArchivedThread(info.threadId);
    client.receiveServerFrame(
      JSON.stringify({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info }),
    );
  }
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
  );
  renderThread(info.threadId, active, host);
}

export function threadRoot(): Element {
  const root = document.querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error('no thread view is mounted');
  return root;
}

export function receive(frame: Record<string, unknown>): Promise<void> {
  return act(async () => getAgentThreadClient().receiveServerFrame(JSON.stringify(frame)));
}

interface SentFrame {
  readonly reqId?: string;
  readonly content?: string;
  readonly attachments?: readonly AttachmentPart[];
}

export function framesOf(op: string): SentFrame[] {
  return sent
    .map(parseThreadClientFrame)
    .filter((frame) => frame?.op === op)
    .map((frame) => frame as SentFrame);
}

export async function nextFrame(op: string, count: number): Promise<string> {
  await waitFor(() => expect(framesOf(op)).toHaveLength(count));
  const reqId = framesOf(op)[count - 1]?.reqId;
  if (reqId === undefined) throw new Error(`no reqId on ${op} frame ${count}`);
  return reqId;
}

export async function typeDraft(threadId: string, text: string): Promise<void> {
  await act(async () =>
    stageThreadDraftContent(threadId, {
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      attachments: [],
    }),
  );
}
