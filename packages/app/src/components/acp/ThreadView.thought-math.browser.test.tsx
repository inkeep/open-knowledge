import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

class Socket {
  static OPEN = 1;
  readyState = 1;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

let query: QueryClient | null = null;

afterEach(() => {
  query?.clear();
  query = null;
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
});

const THREAD_ID = 'thought-math-thread';

function mountThread(events: ThreadEvent[]): void {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: THREAD_ID,
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: events.length - 1,
    modes: null,
    configOptions: null,
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://thought-math/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: THREAD_ID, fromSeq: 0, events }),
  );
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <div className="h-[40rem] w-[40rem]">
            <ThreadView info={info} />
          </div>
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

test('math in an opened Thinking block keeps its own sizing', async () => {
  mountThread([
    { kind: 'user_message', content: 'What is the variance?', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'The variance is $$\\sigma^2$$ here.' },
      },
      ts: 3,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ]);
  await userEvent.click(await screen.findByTestId('agent-thread-thought-toggle'));

  const thought = screen.getByTestId('agent-thread-thought');
  const katex = await vi.waitFor(
    () => {
      const found = thought.querySelector<HTMLElement>('.katex');
      if (found === null) throw new Error('no math yet');
      return found;
    },
    { timeout: 5_000 },
  );
  const textSize = Number.parseFloat(
    getComputedStyle(thought.querySelector('p') ?? thought).fontSize,
  );
  expect(Number.parseFloat(getComputedStyle(katex).fontSize)).toBeGreaterThan(textSize * 1.1);
});
