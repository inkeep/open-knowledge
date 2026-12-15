import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { readManagedHashHistoryEntry } from '@/lib/doc-hash';
import { i18n } from '@/lib/i18n';
import { consumeWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import {
  type AgentFollowRequest,
  isFollowingAgent,
  publishAgentFollow,
  subscribeToAgentFollowRequests,
} from '@/presence/follow-target-store';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { loadFollowFilePref, saveFollowFilePref } from './follow-file';
import { ThreadView } from './ThreadView';

const documents = vi.hoisted(() => ({ systemProvider: null as { awareness: unknown } | null }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: documents.systemProvider, activeDocName: null }),
  useOptionalDocumentContext: () => ({
    systemProvider: documents.systemProvider,
    activeDocName: null,
  }),
}));

const FOLLOW_PREF_KEY = 'ok-acp-follow-file-v1';

class Socket {
  static OPEN = 1;
  static sent: string[] = [];
  readyState = 1;
  send(raw: string): void {
    Socket.sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}

let query: QueryClient | null = null;

const NOTES = [
  'one',
  'two',
  'three',
  'start',
  'elsewhere',
  'today',
  'yesterday',
  'mine',
  'earlier',
  'theirs',
];

function publishNotes(): void {
  publishListedDocuments(
    Object.fromEntries(NOTES.map((name) => [`notes/${name}`, `notes/${name}.md`])),
  );
}

beforeEach(publishNotes);

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  documents.systemProvider = null;
  query?.clear();
  query = null;
  Socket.sent = [];
  publishAgentFollow(null);
  saveFollowFilePref(true);
  localStorage.removeItem(FOLLOW_PREF_KEY);
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const chat = (title: string): ThreadInfo => ({
  threadId: `follow-${crypto.randomUUID()}`,
  agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
  title,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
});

const runningChat = (title: string): ThreadInfo => ({
  ...chat(title),
  agent: { id: 'claude-acp', source: 'registry', name: 'Claude' },
  status: 'running',
  lastSeq: 1,
});

const TURN_STARTED: ThreadEvent[] = [
  { kind: 'user_message', content: 'Update the notes', ts: 1 },
  { kind: 'turn_started', ts: 2 },
];

function mountChats(infos: ThreadInfo[], eventsByThread: Record<string, ThreadEvent[]> = {}): void {
  vi.stubGlobal('WebSocket', Socket);
  const client = getAgentThreadClient();
  client.setUrl('ws://follow-agent/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: infos }));
  for (const info of infos) {
    client.receiveServerFrame(
      JSON.stringify({
        op: 'events',
        threadId: info.threadId,
        fromSeq: 0,
        events: eventsByThread[info.threadId] ?? [],
      }),
    );
  }
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          {infos.map((info) => (
            <section key={info.threadId} aria-label={info.title} className="h-[20rem] w-[40rem]">
              <ThreadView info={info} />
            </section>
          ))}
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function followChatAgent(threadId: string): void {
  publishAgentFollow({
    target: {
      agentId: threadAgentSessionId(threadId),
      name: 'Claude',
      color: '#d97757',
      currentDoc: null,
    },
    stop: () => publishAgentFollow(null),
  });
}

function receive(threadId: string, fromSeq: number, events: ThreadEvent[]): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(
      JSON.stringify({ op: 'events', threadId, fromSeq, events }),
    );
  });
}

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

const agentSays = (text: string): ThreadEvent => ({
  kind: 'session_update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  ts: 3,
});

function recordFollowRequests(): AgentFollowRequest[] {
  const requests: AgentFollowRequest[] = [];
  onTestFinished(
    subscribeToAgentFollowRequests((request) => {
      requests.push(request);
    }),
  );
  return requests;
}

async function sendAccepted(info: ThreadInfo, text: string): Promise<void> {
  const composer = screen.getByRole('textbox', { name: `Message ${info.agent.name}` });
  await userEvent.click(composer);
  await userEvent.keyboard(text);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  let reqId: unknown;
  await vi.waitFor(() => {
    reqId = Socket.sent
      .map((raw) => JSON.parse(raw) as { op?: string; threadId?: string; reqId?: string })
      .find((frame) => frame.op === 'prompt' && frame.threadId === info.threadId)?.reqId;
    expect(reqId).toBeDefined();
  });
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'message_accepted', reqId }));
  });
  await vi.waitFor(() => expect(composer.textContent).toBe(''));
}

test("sending a message in a chat starts following that chat's agent", async () => {
  const requests = recordFollowRequests();
  const info = chat('Chat A');
  mountChats([info]);

  await sendAccepted(info, 'Update the notes');

  expect(requests).toEqual([{ agentId: threadAgentSessionId(info.threadId), name: 'Codex' }]);
});

test('with the Follow setting off, sending a message starts no following', async () => {
  saveFollowFilePref(false);
  const requests = recordFollowRequests();
  const info = chat('Chat A');
  mountChats([info]);

  await sendAccepted(info, 'Update the notes');

  expect(requests).toEqual([]);
});

const followButtonIn = (title: string): HTMLElement =>
  within(screen.getByRole('region', { name: title })).getByRole('button', {
    name: "Follow the agent's edits",
  });

test('turning Follow off in one chat turns it off in every open chat', async () => {
  mountChats([chat('Chat A'), chat('Chat B')]);
  expect(followButtonIn('Chat A').getAttribute('aria-pressed')).toBe('true');
  expect(followButtonIn('Chat B').getAttribute('aria-pressed')).toBe('true');

  await userEvent.click(followButtonIn('Chat B'));

  expect(followButtonIn('Chat B').getAttribute('aria-pressed')).toBe('false');
  expect(followButtonIn('Chat A').getAttribute('aria-pressed')).toBe('false');
  expect(loadFollowFilePref()).toBe(false);

  await userEvent.click(followButtonIn('Chat A'));

  expect(followButtonIn('Chat A').getAttribute('aria-pressed')).toBe('true');
  expect(followButtonIn('Chat B').getAttribute('aria-pressed')).toBe('true');
  expect(loadFollowFilePref()).toBe(true);
});

test('a Follow choice saved in another window reaches the open chats', async () => {
  mountChats([chat('Chat A')]);
  expect(followButtonIn('Chat A').getAttribute('aria-pressed')).toBe('true');

  localStorage.setItem(FOLLOW_PREF_KEY, '0');
  window.dispatchEvent(
    new StorageEvent('storage', { key: FOLLOW_PREF_KEY, newValue: '0', storageArea: localStorage }),
  );

  await expect.poll(() => followButtonIn('Chat A').getAttribute('aria-pressed')).toBe('false');
  expect(loadFollowFilePref()).toBe(false);
});

test("turning Follow off in a chat stops following that chat's agent, so its next write leaves the page where it is", async () => {
  const working = runningChat('Chat A');
  followChatAgent(working.threadId);
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/one')]);
  expect(window.location.hash).toBe('#/notes/one.md');

  await userEvent.click(followButtonIn('Chat A'));
  receive(working.threadId, 3, [agentWrite('w2', 'notes/two')]);

  expect(window.location.hash).toBe('#/notes/one.md');
  expect(loadFollowFilePref()).toBe(false);
});

test("turning Follow off in one chat leaves a follow of another chat's agent running", async () => {
  const working = runningChat('Chat B');
  followChatAgent(working.threadId);
  mountChats([chat('Chat A'), working], { [working.threadId]: TURN_STARTED });

  await userEvent.click(followButtonIn('Chat A'));

  expect(isFollowingAgent(threadAgentSessionId(working.threadId))).toBe(true);
});

test("following a chat's agent again brings back a chat that stopped following mid-turn", () => {
  const working = runningChat('Chat B');
  followChatAgent(working.threadId);
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/one')]);
  expect(window.location.hash).toBe('#/notes/one.md');

  window.location.hash = '#/notes/elsewhere.md';
  receive(working.threadId, 3, [agentWrite('w2', 'notes/two')]);
  expect(window.location.hash).toBe('#/notes/elsewhere.md');

  act(() => publishAgentFollow(null));
  act(() => followChatAgent(working.threadId));
  receive(working.threadId, 4, [agentWrite('w3', 'notes/three')]);
  expect(window.location.hash).toBe('#/notes/three.md');
});

test('a chat whose agent you do not follow leaves the page where it is', () => {
  const working = runningChat('Chat A');
  window.location.hash = '#/notes/start.md';
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/one')]);

  expect(window.location.hash).toBe('#/notes/start.md');
});

test('a chat waits for an open dialog to close before following its agent to another page', () => {
  const working = runningChat('Chat A');
  followChatAgent(working.threadId);
  window.location.hash = '#/notes/start.md';
  const dialog = render(
    <I18nProvider i18n={i18n}>
      <Dialog open>
        <DialogContent>
          <DialogTitle>Brain settings</DialogTitle>
          <DialogDescription>Project preferences</DialogDescription>
        </DialogContent>
      </Dialog>
    </I18nProvider>,
  );
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/today')]);
  expect(window.location.hash).toBe('#/notes/start.md');

  dialog.unmount();
  receive(working.threadId, 3, [agentSays('Done')]);
  expect(window.location.hash).toBe('#/notes/today.md');
});

test("following a chat's agent to a page is a hash change the workspace did not write, which the navigation handler treats as a deliberate open", async () => {
  const working = runningChat('Chat A');
  followChatAgent(working.threadId);
  window.location.hash = '#/notes/yesterday.md';
  const hashChanges: string[] = [];
  const onHashChange = (event: HashChangeEvent) => hashChanges.push(event.newURL);
  window.addEventListener('hashchange', onHashChange);
  onTestFinished(() => window.removeEventListener('hashchange', onHashChange));
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/today')]);

  expect(window.location.hash).toBe('#/notes/today.md');
  await vi.waitFor(() => expect(hashChanges.at(-1)).toMatch(/#\/notes\/today\.md$/));
  expect(consumeWorkspaceHashWrite(window.location.hash)).toBe(false);
});

test("following a chat's agent to another page opens it in the preview tab instead of a new tab", () => {
  const working = runningChat('Chat A');
  followChatAgent(working.threadId);
  window.location.hash = '#/notes/yesterday.md';
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/today')]);

  expect(window.location.hash).toBe('#/notes/today.md');
  expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition: 'preview' });
});

const FOLLOWER = 'principal-follower';

function agentPresence(writesByThread: Record<string, string>) {
  setBrowserBrainId('brain-chat-follow');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', FOLLOWER));
  publishNotes();
  const now = Date.now();
  const entries = Object.fromEntries(
    Object.entries(writesByThread).map(([threadId, currentDoc]) => [
      `agent-mcp-caller-${threadId}`,
      {
        threadId,
        displayName: 'Agent',
        icon: 'claude',
        color: '#000',
        mode: 'writing',
        currentDoc,
        ts: now,
        docTs: now,
        principalId: FOLLOWER,
      },
    ]),
  );
  return { awareness: { getStates: () => new Map([[1, { agentPresence: entries }]]) } };
}

function watchTurnWhile(working: ThreadInfo, writes: (threadId: string) => Record<string, string>) {
  documents.systemProvider = agentPresence(writes(working.threadId));
  window.location.hash = '#/notes/start.md';
  followChatAgent(working.threadId);
  mountChats([working], { [working.threadId]: TURN_STARTED });
  receive(working.threadId, 2, [agentSays('Working on it')]);
}

test('with no document named in its transcript, a chat follows a document its own agent wrote', () => {
  watchTurnWhile(runningChat('Chat A'), (threadId) => ({
    [threadId]: 'notes/mine',
  }));
  expect(window.location.hash).toBe('#/notes/mine.md');
});

test("after an earlier turn's write, a chat follows a document its own agent wrote this turn without naming it", () => {
  const working = runningChat('Chat A');
  documents.systemProvider = agentPresence({
    [working.threadId]: 'notes/mine',
  });
  window.location.hash = '#/notes/start.md';
  followChatAgent(working.threadId);
  mountChats([working], {
    [working.threadId]: [
      { kind: 'user_message', content: 'Update the notes', ts: 1 },
      { kind: 'turn_started', ts: 2 },
      agentWrite('w0', 'notes/earlier'),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
      { kind: 'user_message', content: 'Now write a bio', ts: 4 },
      { kind: 'turn_started', ts: 5 },
    ],
  });

  receive(working.threadId, 6, [agentSays('Working on it')]);

  expect(window.location.hash).toBe('#/notes/mine.md');
});

test("with no document named in its transcript, a chat stays on the current document when only another chat's agent wrote", () => {
  const other = chat('Chat B');
  watchTurnWhile(runningChat('Chat A'), () => ({
    [other.threadId]: 'notes/theirs',
  }));
  expect(window.location.hash).toBe('#/notes/start.md');
});

test('a chat follows its agent to a page it wrote before the page was listed, once the listing shows it', () => {
  const working = runningChat('Chat A');
  window.location.hash = '#/notes/start.md';
  followChatAgent(working.threadId);
  mountChats([working], { [working.threadId]: TURN_STARTED });

  receive(working.threadId, 2, [agentWrite('w1', 'notes/fresh')]);
  expect(window.location.hash).toBe('#/notes/start.md');

  act(() =>
    publishListedDocuments({
      ...Object.fromEntries(NOTES.map((name) => [`notes/${name}`, `notes/${name}.md`])),
      'notes/fresh': 'notes/fresh.md',
    }),
  );

  expect(window.location.hash).toBe('#/notes/fresh.md');
});
