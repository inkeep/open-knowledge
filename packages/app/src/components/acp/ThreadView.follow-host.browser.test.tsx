import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { AgentFollowHost } from '@/presence/AgentFollowHost';
import {
  type AgentFollowRequest,
  isFollowingAgent,
  mayFollowAgentEdit,
  requestAgentFollow,
  stopFollowingAgent,
  subscribeToAgentFollowRequests,
} from '@/presence/follow-target-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  echoThread,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const { docNameFromHash, hashFromListedDoc } = await import('@/lib/doc-hash');
  const { currentDocumentIndex } = await import('@/editor/page-list-cache');
  const subscribe = (listener: () => void) => {
    window.addEventListener('hashchange', listener);
    return () => window.removeEventListener('hashchange', listener);
  };
  const useDocumentContext = () => ({
    systemProvider: null,
    activeDocName: useSyncExternalStore(subscribe, () =>
      docNameFromHash(window.location.hash, currentDocumentIndex()),
    ),
    openDocument: (docName: string) => {
      const hash = hashFromListedDoc(currentDocumentIndex(), docName);
      if (hash !== null) window.location.assign(hash);
    },
    readOnlyDocument: undefined,
  });
  return { useDocumentContext, useOptionalDocumentContext: useDocumentContext };
});

afterEach(() => {
  resetThreadView();
  __resetPageListCacheForTests();
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
});

const agentWrite = (toolCallId: string, docName: string): ThreadEvent => ({
  kind: 'session_update',
  update: {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Write',
    kind: 'edit',
    status: 'completed',
    rawInput: { docName },
    _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
  },
  ts: 3,
});

test("a chat's own page changes keep the follow that its message started", async () => {
  setPageListCache({
    pages: new Set(['notes/one', 'notes/two']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([
        ['notes/one', storedDocumentPath('notes/one.md')],
        ['notes/two', storedDocumentPath('notes/two.md')],
      ]),
      true,
    ),
  });
  const info = echoThread({
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude' },
    status: 'running',
    lastSeq: 1,
  });
  mountThread(info, [
    { kind: 'user_message', content: 'Update the notes', ts: 1 },
    { kind: 'turn_started', ts: 2 },
  ]);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);
  act(() => requestAgentFollow({ agentId: agent, name: 'Claude' }));
  expect(isFollowingAgent(agent)).toBe(true);

  const moved = new Promise((resolve) =>
    window.addEventListener('hashchange', resolve, { once: true }),
  );
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [agentWrite('w1', 'notes/one')],
  });
  expect(window.location.hash).toBe('#/notes/one.md');
  await act(async () => {
    await moved;
  });

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [agentWrite('w2', 'notes/two')],
  });

  expect(window.location.hash).toBe('#/notes/two.md');
  expect(isFollowingAgent(agent)).toBe(true);
});

test('a message sent to an archived chat follows its agent once the chat resumes', async () => {
  const requests: AgentFollowRequest[] = [];
  onTestFinished(subscribeToAgentFollowRequests((request) => requests.push(request)));
  const info = echoThread({ status: 'exited', archived: true, resumable: true });
  mountThread(info);

  await typeDraft(info.threadId, 'finish the migration');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  expect(requests).toEqual([]);
  await receive({
    op: 'resumed',
    reqId: resume,
    info: { ...info, status: 'running', archived: false },
  });

  await vi.waitFor(() =>
    expect(requests).toEqual([{ agentId: threadAgentSessionId(info.threadId), name: 'Echo' }]),
  );
});

async function sendMessage(info: ThreadInfo, text: string): Promise<void> {
  await typeDraft(info.threadId, text);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const prompt = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId: prompt });
}

async function runTurn(info: ThreadInfo, text: string): Promise<void> {
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      { kind: 'user_message', content: text, ts: 1 },
      { kind: 'turn_started', ts: 2 },
    ],
  });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 3 }],
  });
}

test("a follow that sending a message started ends with the agent's turn, and its next edit can follow it again", async () => {
  const info = echoThread({});
  mountThread(info);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);

  await sendMessage(info, 'What does this page cover?');
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(true));
  await runTurn(info, 'What does this page cover?');

  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(false));
  expect(mayFollowAgentEdit(agent)).toBe(true);
});

test('a follow you started from the avatar keeps running after you message the agent and its turn ends', async () => {
  const info = echoThread({});
  mountThread(info);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);
  act(() => requestAgentFollow({ agentId: agent, name: 'Echo' }));
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(true));

  await sendMessage(info, 'Keep going');
  await runTurn(info, 'Keep going');
  await act(async () => {});

  expect(isFollowingAgent(agent)).toBe(true);
});

test('a follow you stop mid-turn and start again from the avatar keeps running after the turn ends', async () => {
  const info = echoThread({});
  mountThread(info);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);
  await sendMessage(info, 'Tidy the notes');
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(true));

  act(() => stopFollowingAgent());
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(false));
  act(() => requestAgentFollow({ agentId: agent, name: 'Echo' }));
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(true));
  await runTurn(info, 'Tidy the notes');
  await act(async () => {});

  expect(isFollowingAgent(agent)).toBe(true);
});
