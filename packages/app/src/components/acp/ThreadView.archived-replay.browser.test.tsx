import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import {
  connectThreads,
  echoThread,
  receive,
  renderThread,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

const startup: ThreadEvent[] = [
  { kind: 'status', status: 'spawning', ts: 1 },
  { kind: 'status', status: 'spawning', ts: 2 },
  { kind: 'status', status: 'ready', ts: 3 },
];

function openArchive(lastSeq: number) {
  const info = echoThread({ archived: true, status: 'exited', lastSeq });
  connectThreads([info]);
  getAgentThreadClient().openArchivedThread(info.threadId);
  renderThread(info.threadId);
  return info;
}

const transcript = page.getByTestId('agent-thread-transcript');
const loading = transcript.getByText('Loading the chat', { exact: true });

test('an archived chat indicates loading while its replay is outstanding', async () => {
  const info = openArchive(-1);
  await expect.element(loading).toBeInTheDocument();

  await receive({
    op: 'subscribed',
    threadId: info.threadId,
    fromSeq: 0,
    info: { ...info, lastSeq: 2 },
  });
  expect(loading.query()).toBeInTheDocument();
});

test('an archived chat stops indicating loading after replaying only startup events', async () => {
  const info = openArchive(2);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await expect.element(loading).toBeInTheDocument();
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: startup });

  expect(getAgentThreadClient().getThread(info.threadId)?.lastSeq).toBe(2);
  expect(transcript.element()).toBeVisible();
  expect(loading.query()).not.toBeInTheDocument();
});

test('an archived chat keeps loading between replay batches until it receives the advertised tail', async () => {
  const info = openArchive(2);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await expect.element(loading).toBeInTheDocument();

  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: startup.slice(0, 2) });
  expect(getAgentThreadClient().getThread(info.threadId)?.lastSeq).toBe(1);
  expect(loading.query()).toBeInTheDocument();

  await receive({ op: 'events', threadId: info.threadId, fromSeq: 2, events: startup.slice(2) });
  expect(getAgentThreadClient().getThread(info.threadId)?.lastSeq).toBe(2);
  expect(transcript.element()).toBeVisible();
  expect(loading.query()).not.toBeInTheDocument();
});

test('opening a populated archived chat displays both saved messages', async () => {
  const info = openArchive(10);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  const events: ThreadEvent[] = [
    ...startup,
    { kind: 'title_changed', title: 'Blue heron question', ts: 4 },
    { kind: 'user_message', content: 'Blue heron question', ts: 5 },
    { kind: 'turn_started', ts: 6 },
    { kind: 'status', status: 'running', ts: 7 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 8 },
    { kind: 'status', status: 'ready', ts: 9 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Blue heron ACK' },
      },
      ts: 10,
    },
    { kind: 'status', status: 'exited', detail: 'thread closed', ts: 11 },
  ];
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events });

  await expect.element(transcript.getByText('Blue heron question', { exact: true })).toBeVisible();
  await expect.element(transcript.getByText('Blue heron ACK', { exact: true })).toBeVisible();
});

test('a reply opened from history shows the time it arrived, the same as while the chat was live', async () => {
  const replied = Date.parse('2026-11-02T15:04:05.000Z');
  const reply = (text: string, ts: number): ThreadEvent => ({
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts,
  });
  const log: ThreadEvent[] = [
    ...startup,
    { kind: 'user_message', content: 'Blue heron question', ts: replied - 60_000 },
    { kind: 'turn_started', ts: replied - 59_000 },
    reply('Blue heron', replied - 5_000),
    reply(' ACK', replied),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: replied + 2_000 },
  ];
  const replyTime = transcript.getByTestId('agent-thread-agent-reply-sent-at');

  const live = echoThread({ lastSeq: log.length - 1 });
  connectThreads([live]);
  renderThread(live.threadId);
  await receive({ op: 'events', threadId: live.threadId, fromSeq: 0, events: log });
  await expect.element(replyTime).toBeInTheDocument();
  const shownLive = replyTime.element().getAttribute('datetime');
  resetThreadView();

  const archived = openArchive(log.length - 1);
  await receive({ op: 'subscribed', threadId: archived.threadId, fromSeq: 0, info: archived });
  await receive({ op: 'events', threadId: archived.threadId, fromSeq: 0, events: log });
  await expect.element(replyTime).toBeInTheDocument();

  expect([shownLive, replyTime.element().getAttribute('datetime')]).toEqual([
    '2026-11-02T15:04:05.000Z',
    '2026-11-02T15:04:05.000Z',
  ]);
});

test('an empty archive opened after returning to a brain settles only at acknowledgment', async () => {
  const archive = echoThread({ archived: true, status: 'exited', lastSeq: -1 });
  const working = echoThread({ status: 'running' });
  connectThreads([archive, working]);
  const client = getAgentThreadClient();
  const scope = client.getThreadScope();
  client.keepWhileUnfinished();
  expect(scope).not.toBeNull();
  expect(client.getThreadScope()).toBe(scope);
  client.showAt(scope);
  await receive({ op: 'threads', threads: [archive, working] });

  client.openArchivedThread(archive.threadId);
  renderThread(archive.threadId);
  await expect.element(loading).toBeInTheDocument();
  await receive({ op: 'subscribed', threadId: archive.threadId, fromSeq: 0, info: archive });

  expect(transcript.element()).toBeVisible();
  expect(loading.query()).not.toBeInTheDocument();
});
