import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render as rtlRender } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { RenderedItem, ThreadRenderModel } from '@/lib/acp/thread-event-model';
import { MockComposerMentionInput } from './composer-mention-input.test-helper';

const render = (ui: Parameters<typeof rtlRender>[0]) => {
  const queryClient = new QueryClient();
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    ),
  });
};

let model: ThreadRenderModel | null = null;

vi.doMock('@/lib/acp/thread-client', () => ({
  getAgentThreadClient: () => ({
    respondPermission: () => {},
    respondRuntimeConsent: () => {},
    cancel: () => {},
    prompt: () => {},
    editQueued: () => {},
    removeQueued: () => {},
    setMode: async () => false,
    setConfigOption: async () => false,
    closeThread: () => {},
    createThread: async () => {
      throw new Error('unused');
    },
    resumeThread: async () => {
      throw new Error('unused');
    },
  }),
  ThreadAttachmentsUnavailableError: class ThreadAttachmentsUnavailableError extends Error {},
  ThreadChannelUnavailableError: class ThreadChannelUnavailableError extends Error {},
  ThreadResumeError: class ThreadResumeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  useAgentThread: () => ({ info: undefined, events: [], lastSeq: 5 }),
  useAgentThreadModel: () => model,
  useAgentThreadDeliversOpenFile: () => false,
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null }),
}));
vi.doMock('@/lib/use-brain', () => ({ useBrain: () => null }));
vi.doMock('@/components/acp/AgentMarkdown', () => ({
  AgentMarkdown: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.doMock('@/editor/ComposerMentionInput', () => ({
  ComposerMentionInput: MockComposerMentionInput,
}));
vi.doMock('@/comments/queue-attachment', () => ({ prepareQueuedComments: async () => [] }));

const { ThreadView } = await import('./ThreadView');

function info(): ThreadInfo {
  return {
    threadId: 'thread-1',
    agent: { id: 'claude', name: 'Claude Agent', source: 'registry' },
    title: 'Test thread',
    status: 'running',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: false,
  };
}

const message: RenderedItem = {
  kind: 'message',
  role: 'agent',
  text: 'hello',
  messageId: 'm1',
  turn: 1,
  sentAt: 2,
};

afterEach(() => {
  cleanup();
  model = null;
});

describe('live-turn working row', () => {
  test('does not cascade as the idle line rotates', () => {
    vi.useFakeTimers();
    try {
      model = {
        items: [message],
        plan: [],
        turnActive: true,
        turns: [],
        tokenUsage: null,
        terminals: {},
        permissionsByToolCall: {},
        toolCallSpans: {},
        thoughtSpans: {},
      };
      const { getByTestId } = render(<ThreadView info={info()} />);
      expect(getByTestId('agent-thread-working')).toBeTruthy();

      for (const ms of [11_000, 21_000, 61_000, 60_000, 120_000]) {
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      }
      expect(getByTestId('agent-thread-working')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not cascade when the turn ends mid-rotation', () => {
    vi.useFakeTimers();
    try {
      model = {
        items: [message],
        plan: [],
        turnActive: true,
        turns: [],
        tokenUsage: null,
        terminals: {},
        permissionsByToolCall: {},
        toolCallSpans: {},
        thoughtSpans: {},
      };
      const { rerender, queryByTestId } = render(<ThreadView info={info()} />);
      act(() => {
        vi.advanceTimersByTime(95_000);
      });

      model = { ...model, turnActive: false };
      rerender(<ThreadView info={info()} />);
      expect(queryByTestId('agent-thread-working')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
