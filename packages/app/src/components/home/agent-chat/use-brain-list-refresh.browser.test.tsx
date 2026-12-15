import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import {
  connectThreads,
  echoThread,
  receive,
  resetThreadView,
} from '@/components/acp/thread-view-socket.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { useBrainListRefreshOnAgentTurns } from './use-brain-list-refresh';

afterEach(resetThreadView);

const reads = { workspace: 0, thisMac: 0 };

function Probe() {
  useBrainListRefreshOnAgentTurns();
  useQuery({
    queryKey: settingsKeys('account-1').brains('workspace-1'),
    queryFn: async () => {
      reads.workspace += 1;
      return { items: [] };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  useQuery({
    queryKey: thisComputerBrainsReadOptions().queryKey,
    queryFn: async () => {
      reads.thisMac += 1;
      return [];
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  return null;
}

async function mountProbe(): Promise<void> {
  reads.workspace = 0;
  reads.thisMac = 0;
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queries}>
      <Probe />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(reads).toEqual({ workspace: 1, thisMac: 1 }));
}

test('a live turn end reads the brain lists again even when a queued prompt keeps the chat running', async () => {
  const info = echoThread({ status: 'running', lastSeq: 0 });
  connectThreads([info]);
  await mountProbe();
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [{ kind: 'turn_started', ts: 1 }],
  });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
      { kind: 'user_message', content: 'Next queued prompt', ts: 3 },
      { kind: 'turn_started', ts: 4 },
    ],
  });

  await waitFor(() => expect(reads).toEqual({ workspace: 2, thisMac: 2 }));
});

test('a replayed turn end does not read the brain lists again', async () => {
  const info = echoThread({ status: 'ready', lastSeq: 1 });
  connectThreads([info]);
  await mountProbe();
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      { kind: 'turn_started', ts: 1 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
    ],
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

  expect(reads).toEqual({ workspace: 1, thisMac: 1 });
});
