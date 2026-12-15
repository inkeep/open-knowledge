import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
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

const THREAD_ID = 'consent-thread';

function mountThread(events: ThreadEvent[], state: 'live' | 'retried' | 'archived'): void {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: THREAD_ID,
    agent: { id: 'gemini', source: 'registry', name: 'Gemini CLI' },
    title: 'Chat',
    status: state === 'archived' ? 'exited' : state === 'retried' ? 'ready' : 'installing',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: events.length - 1,
    modes: null,
    configOptions: null,
    archived: state === 'archived',
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://consent/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  if (state === 'archived') client.openArchivedThread(THREAD_ID);
  client.receiveServerFrame(
    JSON.stringify({ op: 'subscribed', threadId: THREAD_ID, fromSeq: 0, info }),
  );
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

const history: ThreadEvent[] = [
  { kind: 'user_message', content: 'Summarize the notes', ts: 1 },
  { kind: 'turn_started', ts: 2 },
  { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
];

const runtimeRequest: ThreadEvent = {
  kind: 'runtime_consent_request',
  requestId: 'runtime-1',
  runtime: 'node',
  displayName: 'Node.js',
  provides: 'npx',
  version: 'v24.18.0',
  approxSizeMB: 45,
  sourceHost: 'nodejs.org',
  agentName: 'Gemini CLI',
  ts: 4,
};

function mountArchivedThread(events: ThreadEvent[]): void {
  mountThread(events, 'archived');
}

test('a chat retried back to ready shows the requests its earlier launch withdrew as ended', async () => {
  mountThread(
    [
      runtimeRequest,
      { kind: 'runtime_consent_resolved', requestId: 'runtime-1', decision: 'closed', ts: 5 },
      {
        kind: 'pi_bridge_consent_request',
        requestId: 'pi-1',
        agentName: 'pi',
        bridgePath: '/brain/.pi/extensions/open-knowledge.ts',
        cwd: '/brain',
        ts: 6,
      },
      { kind: 'pi_bridge_consent_resolved', requestId: 'pi-1', decision: 'closed', ts: 7 },
      { kind: 'status', status: 'ready', ts: 8 },
    ],
    'retried',
  );

  expect(await screen.findByTestId('agent-thread-runtime-consent')).toHaveTextContent(
    'The Node.js download request ended when the agent stopped.',
  );
  expect(screen.getByTestId('agent-thread-pi-bridge')).toHaveTextContent(
    'The request to enable OpenKnowledge tools ended when the agent stopped.',
  );
  expect(screen.queryByTestId('agent-thread-runtime-consent-allow')).toBeNull();
  expect(screen.queryByTestId('agent-thread-pi-bridge-allow')).toBeNull();
});

test('a live chat still offers its pending runtime download', async () => {
  mountThread([runtimeRequest], 'live');

  expect(await screen.findByTestId('agent-thread-runtime-consent-allow')).toBeVisible();
  expect(screen.getByTestId('agent-thread-runtime-consent-decline')).toBeVisible();
});

describe('a consent request the agent stopped before anyone answered', () => {
  test('a request in a chat saved before its end was recorded also reads as ended', async () => {
    mountArchivedThread([...history, runtimeRequest]);

    expect(await screen.findByTestId('agent-thread-runtime-consent')).toHaveTextContent(
      'The Node.js download request ended when the agent stopped.',
    );
    expect(screen.queryByTestId('agent-thread-runtime-consent-allow')).toBeNull();
  });

  test('a runtime download request reads as ended and offers no buttons', async () => {
    mountArchivedThread([
      ...history,
      runtimeRequest,
      { kind: 'runtime_consent_resolved', requestId: 'runtime-1', decision: 'closed', ts: 5 },
    ]);

    expect(await screen.findByTestId('agent-thread-runtime-consent')).toHaveTextContent(
      'The Node.js download request ended when the agent stopped.',
    );
    expect(screen.queryByTestId('agent-thread-runtime-consent-allow')).toBeNull();
    expect(screen.queryByTestId('agent-thread-runtime-consent-decline')).toBeNull();
  });

  test('a request to enable Open Knowledge tools reads as ended and offers no buttons', async () => {
    mountArchivedThread([
      ...history,
      {
        kind: 'pi_bridge_consent_request',
        requestId: 'pi-1',
        agentName: 'pi',
        bridgePath: '/brain/.pi/extensions/open-knowledge.ts',
        cwd: '/brain',
        ts: 4,
      },
      { kind: 'pi_bridge_consent_resolved', requestId: 'pi-1', decision: 'closed', ts: 5 },
    ]);

    const row = await screen.findByTestId('agent-thread-pi-bridge');
    expect(row).toHaveTextContent(
      'The request to enable OpenKnowledge tools ended when the agent stopped.',
    );
    expect(screen.queryByTestId('agent-thread-pi-bridge-allow')).toBeNull();
    expect(screen.queryByTestId('agent-thread-pi-bridge-decline')).toBeNull();
  });
});
