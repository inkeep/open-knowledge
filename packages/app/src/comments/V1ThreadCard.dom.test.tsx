import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import 'fake-indexeddb/auto';
import type { ThreadInfo, ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  type DeviceBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { render as renderComponent } from '@/test-utils/render-with-queries.test-helper';

const fixture = vi.hoisted(() => ({ workspace: 'thread-workspace' }));
const agentHost = vi.hoisted(() => ({
  rosterLoaded: true,
  chats: new Map<string, import('@/lib/acp/thread-client').ThreadState>(),
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  useAgentChatHost: () => 'home:this-computer',
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () =>
      agentHost.rosterLoaded ? new Set(agentHost.chats.keys()) : null,
    getThread: (chatId: string) => agentHost.chats.get(chatId) ?? null,
    subscribe: (listener: () => void) => {
      agentHost.listeners.add(listener);
      return () => agentHost.listeners.delete(listener);
    },
    refreshThreads: async () => [...agentHost.chats.values()].map((chat) => chat.info),
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'principal-me', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/editor/extensions/wiki-link-suggestion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/extensions/wiki-link-suggestion')>()),
  fetchPages: async () => [{ docName: 'notes/plan.md', title: 'Plan', kind: 'page' }],
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import {
  claimCommentAgentLaunch,
  failCommentAgentLaunch,
  recordCommentAgentChat,
} from './comment-agent-launches';
import {
  listCommentOutbox,
  loadCommentDraftState,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { formatCommentTimestamp } from './comment-timestamp';
import { subscribeToOpenAgentChatRequests } from './open-agent-chat';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { V1ThreadCard } from './V1ThreadCard';

function TranslatedOutbox({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <CommentOutboxProvider>{children}</CommentOutboxProvider>
    </I18nProvider>
  );
}

function render(ui: ReactNode) {
  return renderComponent(ui, { wrapper: TranslatedOutbox });
}

function thread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc-1',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'private',
    createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(2000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: 'message-root',
        threadId: 'thread-1',
        createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Root message',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: 'message-reply',
        threadId: 'thread-1',
        createdBy: { userId: 'principal-other', name: 'Sheila', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Reply message',
        createdAt: new Date(2000).toISOString(),
        updatedAt: null,
      },
    ],
    ...overrides,
  };
}

function renderCard(overrides: Partial<Parameters<typeof V1ThreadCard>[0]> = {}) {
  const props: Parameters<typeof V1ThreadCard>[0] = {
    thread: thread(),
    anchorState: 'attached',
    anchorText: 'Selected passage',
    principalId: 'principal-me',
    active: false,
    focused: false,
    cardRef: () => {},
    onDeleteMessage: vi.fn(async () => ({ kind: 'applied' as const })),
    onStatus: vi.fn(async () => ({ kind: 'applied' as const })),
    onDeleteThread: vi.fn(async () => ({ kind: 'applied' as const })),
    ...overrides,
  };
  return {
    props,
    view: render(
      <TooltipProvider>
        <V1ThreadCard {...props} />
      </TooltipProvider>,
    ),
  };
}

async function replaceEditorText(field: HTMLElement, text: string) {
  await act(async () => {
    const paragraph = field.querySelector('p');
    if (!paragraph) throw new Error('Missing comment editor paragraph');
    paragraph.textContent = text;
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

let BRAIN_ID: DeviceBrainId;
let LOCAL_BACKEND = '';

async function queued(body: string) {
  const session = await openCommentDraftSession({
    backendId: LOCAL_BACKEND,
    brainKey: LOCAL_BACKEND,
    principalId: 'principal-me',
    branch: 'main',
  });
  return (await listCommentOutbox(session)).find(
    (record) => record.operation.payload.body === body,
  );
}

beforeEach(() => {
  fixture.workspace = crypto.randomUUID();
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  BRAIN_ID = issued;
  LOCAL_BACKEND = `local/${issued}`;
  enterBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
  });
});

afterEach(() => {
  cleanup();
  emitOpenThread(null);
  switchBrainScope({ brainPath: null });
});

function showCloudBrain(): void {
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  if (server === undefined || brainId === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Cloud brain',
  });
}

describe('SQLite comment thread card', () => {
  test('an invalid restored mention does not leave reply or thread controls pending', async () => {
    const session = await openCommentDraftSession({
      backendId: LOCAL_BACKEND,
      brainKey: LOCAL_BACKEND,
      principalId: 'principal-me',
      branch: 'main',
    });
    await saveCommentDraft(
      session,
      {
        id: 'reply:thread-1',
        kind: 'reply',
        docId: 'doc-1',
        threadId: 'thread-1',
        value: {
          body: 'Hi @Bob',
          mentions: [
            {
              userId: 'usr_7km2xp9qa4ls',
              start: 0,
              end: 100,
            },
          ],
        },
      },
      null,
    );
    const onStatus = vi.fn(async () => ({ kind: 'applied' as const }));
    renderCard({ active: true, onStatus });
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toBe('Hi @Bob'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.getByRole('alert').textContent).toContain('Could not post this comment');
    const resolve = screen.getByRole('button', { name: 'Resolve' });
    expect(resolve.hasAttribute('disabled')).toBe(false);
    fireEvent.click(resolve);
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('resolved'));
    expect(await listCommentOutbox(session)).toEqual([]);
  });

  test('shows an edit marker while keeping the original posting time', () => {
    const edited = thread();
    const root = edited.messages[0];
    if (!root) throw new Error('Missing root message.');
    root.updatedAt = new Date(Date.parse(root.createdAt) + 1).toISOString();
    renderCard({ thread: edited });
    expect(screen.getByText('Edited')).toBeTruthy();
    expect(screen.getAllByText('Edited')).toHaveLength(1);
    expect(
      screen
        .getAllByText(formatCommentTimestamp(1000, 'en', Date.now()))[0]
        ?.getAttribute('datetime'),
    ).toBe(new Date(1000).toISOString());
  });

  test('renders the current name and preserves the user token when editing around it', async () => {
    const userId = 'usr_7km2xp9qa4ls';
    const root = thread().messages[0];
    if (!root) throw new Error('Missing root fixture');
    renderCard({
      active: true,
      thread: thread({
        visibility: 'shared',
        messages: [
          {
            ...root,
            body: `Hi <@${userId}>`,
            resolvedMentions: [{ userId, name: 'Alex', image: null, email: '' }],
          },
        ],
      }),
    });
    const rendered = screen.getByText('Alex');
    expect(rendered.getAttribute('data-user-id')).toBe(userId);
    expect(rendered.hasAttribute('data-user-mention')).toBe(true);
    expect(screen.queryByText(`<@${userId}>`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    expect(editor.textContent).toBe('Hi Alex');
    await replaceEditorText(editor, 'Hi Alex, please review');
    fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(async () => expect(await queued(`Hi <@${userId}>, please review`)).toBeTruthy());
  });

  test('renders a resolved Markdown link and leaves an unavailable file inert', () => {
    const root = thread().messages[0];
    if (!root) throw new Error('Missing root fixture');
    renderCard({
      thread: thread({
        messages: [
          {
            ...root,
            body: 'Read [Plan](/notes/renamed.mdx) and [missing](/missing.md)',
            resolvedDocuments: [
              { target: 'notes/renamed.mdx', path: 'notes/renamed.mdx' },
              { target: 'missing.md', path: null },
            ],
          },
        ],
      }),
    });
    const link = screen.getByRole('link', { name: 'Plan' });
    expect(link.getAttribute('href')).toContain('notes/renamed');
    expect(screen.queryByRole('link', { name: 'missing' })).toBeNull();
    expect(screen.getByText('missing')).toBeTruthy();
  });

  test('shows an agent reply under its distinct author name', () => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    const root = thread().messages[0];
    if (root === undefined) throw new Error('Missing root fixture');
    const reply = {
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc-1',
      id: 'message-agent',
      threadId: 'thread-1',
      createdBy: { userId: 'principal-sheila', name: 'Sheila', image: null, email: '' },
      actor: { name: 'Agent' },
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'I updated the draft.',
      createdAt: new Date(2000).toISOString(),
      updatedAt: null,
    };
    const { view } = renderCard({
      thread: thread({ messages: [root, reply] }),
    });

    expect(screen.getByText(exactTextContent("Sheila's agent"))).toBeTruthy();
    expect(screen.getByText('I updated the draft.')).toBeTruthy();
    expect(view.container.querySelector('svg.lucide-sparkles')).toBeTruthy();
  });

  test('shows the selected passage and opens its anchor', () => {
    const onAnchorSelect = vi.fn();
    renderCard({ anchorText: 'the selected passage', onAnchorSelect });

    fireEvent.click(screen.getByRole('button', { name: '“the selected passage”' }));
    expect(onAnchorSelect).toHaveBeenCalledOnce();
  });

  test('shows a property address instead of a text quote', () => {
    renderCard({
      thread: thread({ target: { kind: 'property', key: 'owners', path: [0, 'name'] } }),
      anchorText: null,
    });

    expect(screen.getByRole('button', { name: 'owners[0].name' })).toBeTruthy();
  });

  test('a commented passage that could not be loaded is named as such while the discussion stays readable', () => {
    const onRetryAnchor = vi.fn();
    renderCard({ anchorState: 'unavailable', anchorText: null, onRetryAnchor });

    expect(screen.getByText("The commented text couldn't be loaded.")).toBeTruthy();
    expect(screen.getByText('Root message')).toBeTruthy();
    expect(screen.getByText('Reply message')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetryAnchor).toHaveBeenCalledOnce();
  });

  test('offers manual re-placement for context-lost text', async () => {
    const onReattach = vi.fn(async () => ({ kind: 'applied' as const }));
    renderCard({ anchorState: 'context-lost', anchorText: null, onReattach });

    const button = screen.getByRole('button', { name: 'Re-place on selected text' });
    expect(fireEvent.mouseDown(button)).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(onReattach).toHaveBeenCalledOnce());
  });

  test('shows message edit controls only after selecting the thread', () => {
    const inactive = renderCard();

    expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
    inactive.view.unmount();

    renderCard({ active: true });

    expect(screen.getAllByRole('button', { name: 'Edit message' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));

    expect(screen.getByRole('button', { name: 'Delete message' })).toBeTruthy();
  });

  test('queues an edited message with Enter and preserves Shift+Enter for a newline', async () => {
    renderCard({ active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    await replaceEditorText(editor, 'Edited root');

    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true });
    expect(editor.querySelector('br:not(.ProseMirror-trailingBreak)')).toBeTruthy();

    fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(async () =>
      expect((await queued('Edited root'))?.operation).toMatchObject({
        kind: 'edit',
        messageId: 'message-root',
      }),
    );
  });

  test('places the cursor at the end when editing a message', async () => {
    renderCard({ active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));

    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    await waitFor(() => expect(editor).toBe(document.activeElement));
    expect(window.getSelection()?.anchorOffset).toBe(editor.textContent?.length);
  });

  test('shows only the time for messages created today', () => {
    const now = new Date(2026, 8, 15, 16, 0);
    const today = new Date(2026, 8, 15, 12, 6);
    const earlier = new Date(2026, 8, 14, 12, 6);

    expect(formatCommentTimestamp(today.toISOString(), 'en', now.getTime())).toBe(
      new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(today),
    );
    expect(formatCommentTimestamp(earlier.toISOString(), 'en', now.getTime())).toBe(
      new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(earlier),
    );
  });

  test('selects a thread when its card is clicked', () => {
    renderCard();

    fireEvent.click(screen.getByTestId('comment-thread-thread-1'));

    expect(getOpenThread()).toBe('thread-1');
  });

  test('shows the reply field only for the selected thread', () => {
    const inactive = renderCard();
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
    inactive.view.unmount();

    renderCard({ active: true });
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete thread' })).toBeTruthy();
  });

  test('queues replies and edits while delete and resolve use their supplied mutations', async () => {
    const onDeleteMessage = vi.fn(async () => ({ kind: 'applied' as const }));
    const onStatus = vi.fn(async () => ({ kind: 'applied' as const }));
    renderCard({ active: true, onDeleteMessage, onStatus });

    await replaceEditorText(screen.getByRole('textbox', { name: 'Reply' }), 'New reply');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(async () => expect((await queued('New reply'))?.operation.kind).toBe('reply'));

    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete message' }));
    await waitFor(() => expect(onDeleteMessage).toHaveBeenCalledWith('message-root'));

    await replaceEditorText(screen.getByRole('textbox', { name: 'Edit message' }), 'Edited root');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await queued('Edited root'))?.operation.kind).toBe('edit'));

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('resolved'));
  });

  test('labels Enter for replies and does not submit an IME composition', async () => {
    renderCard({ active: true });
    const field = screen.getByRole('textbox', { name: 'Reply' });
    const submit = screen.getByRole('button', { name: 'Reply' });
    expect(submit.textContent).toContain('Reply');
    expect(submit.getAttribute('aria-keyshortcuts')).toBe('Enter');

    await replaceEditorText(field, 'New reply');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });

    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(async () => expect((await queued('New reply'))?.operation.kind).toBe('reply'));
  });
});

function hostAgentsInTheCloudDesktopApp(): void {
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    config: { mcpLauncher: 'cloud', projectPath: fixture.workspace },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
}

describe('agent mentions', () => {
  beforeEach(() => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  });

  afterEach(() => {
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('in the Cloud desktop app, a reply can ask one of your agents, stored by its id', async () => {
    hostAgentsInTheCloudDesktopApp();
    renderCard({ active: true });
    const field = screen.getByRole('textbox', { name: 'Reply' });

    await replaceEditorText(field, '@Co');
    fireEvent.click(await screen.findByRole('option', { name: 'Mention your agent Codex' }));
    expect(field.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');
    await replaceEditorText(field, 'Codex tighten this');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));

    await waitFor(async () =>
      expect((await queued('<@a:codex-acp> tighten this'))?.operation.kind).toBe('reply'),
    );
  });
  test.each([
    { where: 'the Cloud desktop app', setUp: hostAgentsInTheCloudDesktopApp },
    { where: 'the browser', setUp: () => {} },
  ])('a plain reply from $where is queued as just its text', async ({ setUp }) => {
    setUp();
    renderCard({ active: true });

    await replaceEditorText(screen.getByRole('textbox', { name: 'Reply' }), 'Annual, please.');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));

    await waitFor(async () =>
      expect((await queued('Annual, please.'))?.operation).toMatchObject({ kind: 'reply' }),
    );
    expect((await queued('Annual, please.'))?.operation.payload).toEqual({
      body: 'Annual, please.',
    });
  });

  function agentRequestThread(): CommentThread {
    return thread({
      visibility: 'shared',
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-mine',
          threadId: 'thread-1',
          createdBy: { userId: 'principal-me', name: 'Sheila', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: '<@a:codex-acp> tighten this',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
        },
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-dana',
          threadId: 'thread-1',
          createdBy: { userId: 'principal-dana', name: 'Dana', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'And <@a:codex-acp> check the dates',
          createdAt: new Date(2000).toISOString(),
          updatedAt: null,
        },
      ],
    });
  }

  function agentChips(): string[] {
    return [...document.querySelectorAll('[data-agent-mention]')].map(
      (chip) => `${chip.getAttribute('data-agent-id')}:${chip.textContent}`,
    );
  }

  test('your desktop names your own agent; other people’s requests read as their agent', () => {
    hostAgentsInTheCloudDesktopApp();
    showCloudBrain();
    renderCard({ thread: agentRequestThread() });

    expect(agentChips()).toEqual(['codex-acp:Codex', "codex-acp:Dana's Codex"]);
    expect(screen.queryByText('<@a:codex-acp>', { exact: false })).toBeNull();
  });

  test('in the browser, your own request reads as your agent', () => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    renderCard({ thread: agentRequestThread() });

    expect(agentChips()).toEqual(["codex-acp:Sheila's Codex", "codex-acp:Dana's Codex"]);
  });

  test('editing a request keeps the agent it asked', async () => {
    hostAgentsInTheCloudDesktopApp();
    renderCard({ active: true, thread: agentRequestThread() });

    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    expect(editor.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');
    await replaceEditorText(editor, 'Codex tighten this paragraph');
    fireEvent.keyDown(editor, { key: 'Enter' });

    await waitFor(async () =>
      expect((await queued('<@a:codex-acp> tighten this paragraph'))?.operation.kind).toBe('edit'),
    );
  });

  async function offeredAgents(): Promise<string[]> {
    const field = screen.getByRole('textbox', { name: 'Reply' });
    await replaceEditorText(field, '@');
    await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' });
    return screen
      .queryAllByRole('option')
      .map((option) => option.getAttribute('aria-label') ?? '')
      .filter((label) => label.startsWith('Mention your agent'));
  }

  test('only your registry agents are offered, never a custom agent', async () => {
    hostAgentsInTheCloudDesktopApp();
    registerAgent({ source: 'custom', id: 'my-script', name: 'My script' });
    renderCard({ active: true, thread: thread({ visibility: 'shared' }) });

    expect(await offeredAgents()).toEqual(['Mention your agent Codex']);
  });

  test('the browser offers no agents', async () => {
    setBrainRuntime(true);
    renderCard({ active: true, thread: thread({ visibility: 'shared' }) });

    expect(await offeredAgents()).toEqual([]);
  });
});

describe('agent status lines', () => {
  beforeEach(() => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    fixture.workspace = `status-${crypto.randomUUID()}`;
  });

  afterEach(() => {
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    setBrowserBrainId(null);
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    agentHost.rosterLoaded = true;
    agentHost.chats.clear();
  });

  function requestThread(overrides: Partial<CommentThread> = {}): CommentThread {
    return thread({
      visibility: 'shared',
      createdBy: { userId: 'principal-dana', name: '', image: null, email: '' },
      actor: null,
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-dana',
          threadId: 'thread-1',
          createdBy: { userId: 'principal-dana', name: 'Dana', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'This is out of date',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
        },
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-request',
          threadId: 'thread-1',
          createdBy: { userId: 'principal-me', name: 'Sheila', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: '<@a:codex-acp> update it from billing-policy',
          createdAt: new Date(2000).toISOString(),
          updatedAt: null,
        },
      ],
      ...overrides,
    });
  }

  function runAgentsOnThisComputer(): void {
    setBrainRuntime(true);
    (window as { okDesktop?: unknown }).okDesktop = {
      config: {
        mcpLauncher: 'cloud',
        projectKind: 'cloud',
        projectPath: '',
        cloudProject: { projectUrl: `https://cloud.example/projects/${fixture.workspace}` },
      },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    };
    setBrowserBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
    bindBrowserBrainPrincipal({
      id: 'principal-me',
      display_name: 'principal-me',
      display_email: '',
      source: 'authenticated',
      createdAt: '2026-10-01T00:00:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    });
  }

  function liveChat(chatId: string, status: ThreadStatus, turnEnded = status === 'ready'): void {
    const info: ThreadInfo = {
      threadId: chatId,
      agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
      title: 'Codex',
      status,
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: turnEnded ? 1 : 0,
      commentThreadId: 'thread-1',
    };
    agentHost.chats.set(chatId, {
      info,
      events: [
        { kind: 'user_message', content: 'update it', ts: 1 },
        ...(turnEnded
          ? [{ kind: 'turn_ended' as const, stopReason: 'end_turn' as const, ts: 2 }]
          : []),
      ],
      lastSeq: info.lastSeq,
      replayThroughSeq: info.lastSeq,
    });
  }

  async function ranHere(
    chatId: string | null,
    launch: {
      readonly requestMessageId?: string;
      readonly agentId?: string;
      readonly at?: number;
    } = {},
  ): Promise<void> {
    const at = launch.at ?? Date.now();
    const request = {
      threadId: 'thread-1',
      requestMessageId: launch.requestMessageId ?? 'message-request',
      agentId: launch.agentId ?? 'codex-acp',
    };
    await claimCommentAgentLaunch(request, at);
    if (chatId === null) await failCommentAgentLaunch(request);
    else await recordCommentAgentChat(request, { chatId, sinceSeq: -1 }, at);
  }

  function statusLines(): string[] {
    return screen.queryAllByRole('status').map((line) => line.textContent ?? '');
  }

  function messageItem(text: string): HTMLElement {
    const item = screen.getByText(text, { exact: false }).closest('li');
    if (item === null) throw new Error(`No message shows ${text}`);
    return item;
  }

  test('your desktop shows your agent’s state under the comment that asked for it', async () => {
    runAgentsOnThisComputer();
    liveChat('chat-1', 'running');
    await ranHere('chat-1');
    renderCard({ thread: requestThread() });

    await waitFor(() =>
      expect(
        within(messageItem('update it from billing-policy')).getByRole('status').textContent,
      ).toBe('Codex · Working'),
    );
    expect(within(messageItem('This is out of date')).queryByRole('status')).toBeNull();
  });

  test('the browser and other people see no agent state, only the comment', async () => {
    liveChat('chat-1', 'running');
    await ranHere('chat-1');
    renderCard({ thread: requestThread() });
    cleanup();

    runAgentsOnThisComputer();
    renderCard({ principalId: 'principal-dana', thread: requestThread() });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(statusLines()).toEqual([]);
  });

  test.each([
    ['running', 'Working'],
    ['awaiting_permission', 'Needs approval'],
    ['exited', 'Stopped'],
  ] as const)('a %s chat reads as %s', async (status, word) => {
    runAgentsOnThisComputer();
    liveChat('chat-1', status);
    await ranHere('chat-1');
    renderCard({ thread: requestThread() });

    await waitFor(() => expect(statusLines()).toEqual([`Codex · ${word}`]));
  });

  test('a request whose chat is gone or never started reads as Stopped and can be retried', async () => {
    runAgentsOnThisComputer();
    await ranHere('chat-gone', { at: Date.now() - 10 * 60 * 1000 });
    const onRetryAgentRequest = vi.fn(async () => {});
    renderCard({ thread: requestThread(), onRetryAgentRequest });

    await waitFor(() => expect(statusLines()).toEqual(['Codex · Stopped']));
    expect(screen.queryByRole('button', { name: 'Open chat with Codex' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry Codex' }));

    await waitFor(() =>
      expect(onRetryAgentRequest).toHaveBeenCalledWith('message-request', 'codex-acp'),
    );
    cleanup();

    fixture.workspace = `status-${crypto.randomUUID()}`;
    runAgentsOnThisComputer();
    await ranHere(null);
    renderCard({ thread: requestThread(), onRetryAgentRequest });
    await waitFor(() => expect(statusLines()).toEqual(['Codex · Stopped']));
  });

  test('a comment with no linked chat on this computer shows nothing', async () => {
    runAgentsOnThisComputer();
    renderCard({ thread: requestThread() });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(statusLines()).toEqual([]);
  });

  test('the card shows the latest request’s state', async () => {
    runAgentsOnThisComputer();
    showCloudBrain();
    liveChat('chat-1', 'ready');
    await ranHere('chat-1');
    const chat2: ThreadInfo = {
      threadId: 'chat-2',
      agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
      title: 'Claude',
      status: 'awaiting_permission',
      createdAt: 2,
      lastActivityAt: 2,
      lastSeq: 0,
    };
    agentHost.chats.set('chat-2', {
      info: chat2,
      events: [{ kind: 'user_message', content: 'check', ts: 1 }],
      lastSeq: 0,
      replayThroughSeq: 0,
    });
    await ranHere('chat-2', { agentId: 'claude-acp', at: Date.now() + 1 });
    renderCard({ thread: requestThread() });

    await waitFor(() =>
      expect(statusLines()).toEqual(['Codex · Ready', "Sheila's Claude · Needs approval"]),
    );
    expect(screen.queryByRole('button', { name: 'Open chat with Codex' })).toBeNull();
  });

  test('Retry is offered only on a stopped agent this desktop can run, while the thread is open', async () => {
    runAgentsOnThisComputer();
    showCloudBrain();
    const onRetryAgentRequest = vi.fn(async () => {});
    const retries = () => screen.queryAllByRole('button', { name: /^Retry/ }).length;
    liveChat('chat-1', 'running');
    const claimedAt = Date.now();
    await ranHere('chat-1', { at: claimedAt });
    await ranHere(null, { agentId: 'claude-acp', at: claimedAt + 1 });

    renderCard({ thread: requestThread(), onRetryAgentRequest });
    await waitFor(() =>
      expect(statusLines()).toEqual(['Codex · Working', "Sheila's Claude · Stopped"]),
    );
    expect(retries()).toBe(0);
    cleanup();

    agentHost.chats.clear();
    const { view, props } = renderCard({ thread: requestThread(), onRetryAgentRequest });
    await waitFor(() => expect(statusLines().length).toBeGreaterThan(0));
    const open = statusLines();

    view.rerender(
      <TooltipProvider>
        <V1ThreadCard {...props} thread={requestThread({ status: 'resolved' })} />
      </TooltipProvider>,
    );
    expect(statusLines()).toEqual([]);
    expect(retries()).toBe(0);

    view.rerender(
      <TooltipProvider>
        <V1ThreadCard {...props} thread={requestThread()} />
      </TooltipProvider>,
    );
    expect(statusLines()).toEqual(open);
  });

  test('your agent’s chat opens from the comment, even after it finished, until the thread is resolved', async () => {
    runAgentsOnThisComputer();
    liveChat('chat-7', 'exited');
    await ranHere('chat-7');
    const opened: string[] = [];
    const stop = subscribeToOpenAgentChatRequests(
      (chatId) => opened.push(chatId),
      'home:this-computer',
    );
    try {
      const { view, props } = renderCard({ thread: requestThread() });
      fireEvent.click(await screen.findByRole('button', { name: 'Open chat with Codex' }));
      expect(opened).toEqual(['chat-7']);

      view.rerender(
        <TooltipProvider>
          <V1ThreadCard {...props} thread={requestThread({ status: 'resolved' })} />
        </TooltipProvider>,
      );
      expect(screen.queryByRole('button', { name: /^Open chat/ })).toBeNull();
    } finally {
      stop();
    }
  });
});

test('the thread keeps its published root name while the root message is edited', async () => {
  renderCard({ active: true });
  expect(screen.getByRole('article', { name: 'Root message' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await replaceEditorText(field, 'An unfinished replacement');
  expect(screen.getByRole('article', { name: 'Root message' })).toBeTruthy();
  await replaceEditorText(field, 'A different unfinished replacement');
  expect(screen.getByRole('article', { name: 'Root message' })).toBeTruthy();
});

test('renders posted Markdown comments with clickable links and basic blocks', () => {
  const original = thread();
  const { view } = renderCard({
    thread: {
      ...original,
      messages: [
        {
          ...original.messages[0],
          body: '**Review** [guide](https://example.com)\n\n- ✅ Ready',
        },
      ],
    },
  });
  expect(view.container.querySelector('strong')?.textContent).toBe('Review');
  expect(screen.getByRole('link', { name: 'guide' }).getAttribute('href')).toBe(
    'https://example.com',
  );
  expect(view.container.querySelector('ul li')?.textContent).toBe('✅ Ready');
});

test('renders a saved Shift+Enter as a line break rather than literal HTML', () => {
  const original = thread();
  const { view } = renderCard({
    thread: { ...original, messages: [{ ...original.messages[0], body: 'First<br />Second' }] },
  });
  expect(view.container.querySelector('li p br')).toBeTruthy();
  expect(screen.queryByText('First<br />Second')).toBeNull();
});

test('keeps unsafe links and raw HTML inert in posted comments', () => {
  const original = thread();
  const { view } = renderCard({
    thread: {
      ...original,
      messages: [
        {
          ...original.messages[0],
          body: '[unsafe](javascript:alert%281%29) <script>alert(1)</script>',
        },
      ],
    },
  });
  expect(screen.queryByRole('link', { name: 'unsafe' })).toBeNull();
  expect(view.container.querySelector('script')).toBeNull();
  expect(view.container.textContent).toContain('alert(1)');
});

test('opening and saving an unchanged Markdown comment queues no rewrite', async () => {
  const original = thread();
  renderCard({
    active: true,
    thread: { ...original, messages: [{ ...original.messages[0], body: '*Keep this spelling*' }] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Edit message', exact: true }));
  const field = screen.getByRole('textbox', { name: 'Edit message', exact: true });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
  const session = await openCommentDraftSession({
    backendId: LOCAL_BACKEND,
    brainKey: LOCAL_BACKEND,
    principalId: 'principal-me',
    branch: 'main',
  });
  expect(await listCommentOutbox(session)).toEqual([]);
  await waitFor(async () =>
    expect((await loadCommentDraftState(session, 'edit:message-root')).record).toBeNull(),
  );
});

test('non-clickable URL schemes keep their destination visible', () => {
  const original = thread();
  const { view } = renderCard({
    thread: {
      ...original,
      messages: [{ ...original.messages[0], body: '[archive](ftp://example.com/file)' }],
    },
  });
  expect(screen.queryByRole('link', { name: 'archive' })).toBeNull();
  expect(view.container.textContent).toContain('ftp://example.com/file');
});

test('editing a list keeps separate words in the thread accessible name', async () => {
  const original = thread();
  renderCard({
    active: true,
    thread: { ...original, messages: [{ ...original.messages[0], body: '- one\n- two' }] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Edit message', exact: true }));
  expect(screen.getByRole('article', { name: /one\s+two/ })).toBeTruthy();
});

test('non-clickable formatted links show one destination after the whole label', () => {
  const original = thread();
  const { view } = renderCard({
    thread: {
      ...original,
      messages: [
        { ...original.messages[0], body: '[see **the** archive](ftp://example.com/file)' },
      ],
    },
  });
  const paragraph = view.container.querySelector('li p');
  expect(paragraph?.textContent).toBe('see the archive (ftp://example.com/file)');
  expect(paragraph?.querySelector('strong')?.textContent).toBe('the');
  expect(paragraph?.querySelector('a')).toBeNull();
});

test('a non-clickable link whose full formatted label is its URL adds no destination', () => {
  const original = thread();
  const { view } = renderCard({
    thread: {
      ...original,
      messages: [
        { ...original.messages[0], body: '[ftp://**example.com**/file](ftp://example.com/file)' },
      ],
    },
  });
  expect(view.container.querySelector('li p')?.textContent).toBe('ftp://example.com/file');
});
