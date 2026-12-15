import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { routeHref } from '@/lib/app-route';
import { hashFromAssetPath, hashFromFolderPath } from '@/lib/doc-hash';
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
  cleanup();
  query?.clear();
  query = null;
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
});

function mountThread(events: ThreadEvent[]) {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: `mentions-${crypto.randomUUID()}`,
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
  client.setUrl('ws://mentions/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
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

test('a sent message links the files and folders it mentions, as the composer showed them', async () => {
  mountThread([
    {
      kind: 'user_message',
      content: 'Make a skill from @file3.assets/giraffe.png and @handbook, not @other.png.',
      attachments: [
        { kind: 'project-file', path: 'file3.assets/giraffe.png', name: 'giraffe.png' },
        { kind: 'folder', path: 'handbook', name: 'handbook' },
      ],
      ts: 1,
    },
  ]);
  const message = await screen.findByTestId('agent-thread-user-message');

  expect(within(message).getByRole('link', { name: '@file3.assets/giraffe.png' })).toHaveAttribute(
    'href',
    routeHref(hashFromAssetPath('file3.assets/giraffe.png')),
  );
  expect(within(message).getByRole('link', { name: '@handbook' })).toHaveAttribute(
    'href',
    routeHref(hashFromFolderPath('handbook')),
  );
  expect(within(message).queryByRole('link', { name: '@other.png' })).toBeNull();
});
