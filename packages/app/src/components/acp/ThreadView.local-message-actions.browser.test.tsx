import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { RenderedItem, ThreadRenderModel } from '@/lib/acp/thread-event-model';
import type { Brain } from '@/lib/brain-paths';
import { i18n } from '@/lib/i18n';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { MockComposerMentionInput } from './composer-mention-input.test-helper';

const render = (ui: Parameters<typeof rtlRender>[0]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <I18nProvider i18n={i18n}>
          <TooltipProvider>{children}</TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    ),
  });
};

let model: ThreadRenderModel | null = null;
const prompt = vi.fn((_threadId: string, _content: string, _attachments?: unknown) => {});
let launchOutcome: 'started' | 'deduped' | 'failed' = 'started';
let heldLaunch: { promise: Promise<'started' | 'deduped' | 'failed'>; settle: () => void } | null =
  null;
const launchAgentThread = vi.fn(
  (
    _agent: { source: string; id: string },
    _prompt: string | null,
    _documentPath: string | null,
    _titleHint: string | null,
    _stageDraft?: string | null,
    _attachments?: unknown,
  ) => heldLaunch?.promise ?? Promise.resolve(launchOutcome),
);
const resumeThread = vi.fn((..._args: unknown[]) => {});
const createThread = vi.fn((_args: { prompt?: string }) => {});
let resumeRejects = false;
let registeredAgents: readonly {
  source: 'registry' | 'custom';
  id: string;
  name: string;
}[] = [];

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    respondPermission: () => {},
    respondRuntimeConsent: () => {},
    cancel: () => {},
    prompt,
    promptAndConfirm: async (...args: Parameters<typeof prompt>) => {
      prompt(...args);
      return { kind: 'accepted' };
    },
    steer: () => {},
    editQueued: async () => {},
    holdQueued: () => {},
    removeQueued: () => {},
    setMode: async () => false,
    setConfigOption: async () => false,
    closeThread: () => {},
    createThread: async (args: { prompt?: string }) => {
      createThread(args);
      return { threadId: 'thread-2' };
    },
    resumeThread: async (..._args: unknown[]) => {
      resumeThread(..._args);
      if (resumeRejects) throw new Error('resume failed');
    },
    retryThread: async () => {},
    authenticateThread: async () => {},
  }),
  useAgentThread: () => ({ info: undefined, events: [], lastSeq: 5 }),
  useAgentThreadModel: () => model,
  useAgentThreadDeliversOpenFile: () => false,
}));

vi.doMock('@/lib/acp/launch-agent-thread', () => ({
  launchAgentThread,
  hasInflightThreadLaunch: () => false,
}));

vi.doMock('@/lib/acp/registered-agents', () => ({
  useRegisteredAgents: () => registeredAgents,
  useDefaultRegisteredAgent: () => null,
  registerAgent: () => {},
  pickEffectiveDefaultAgent: () => null,
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: 'notes/today.md' }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: 'notes/today.md' }),
}));

let brain: Brain | null = null;
let pageList: PageList | null = null;

vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => brain,
}));

vi.doMock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  useOptionalPageList: () => pageList,
}));

vi.doMock('@/components/acp/AgentMarkdown', () => ({
  AgentMarkdown: ({ text }: { text: string }) => <div data-testid="rendered-markdown">{text}</div>,
}));

vi.doMock('@/editor/ComposerMentionInput', () => ({
  ComposerMentionInput: MockComposerMentionInput,
}));

const { ThreadView } = await import('./ThreadView');

function makeInfo(overrides?: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: 'thread-1',
    agent: { id: 'claude', name: 'Claude Agent', source: 'registry' },
    title: 'Test thread',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: false,
    ...overrides,
  };
}

function userMessage(overrides?: Partial<Extract<RenderedItem, { kind: 'message' }>>) {
  return {
    kind: 'message' as const,
    role: 'user' as const,
    text: 'explain this to me',
    messageId: 'user-0',
    ...overrides,
  };
}

function mountWith(items: RenderedItem[], info?: Partial<ThreadInfo>) {
  model = {
    items,
    plan: [],
    turnActive: false,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
  };
  return render(<ThreadView info={makeInfo(info)} />);
}

async function startEditing(): Promise<void> {
  await userEvent.click(screen.getByTestId('agent-thread-user-message-edit'));
}

async function rewriteTo(text: string): Promise<void> {
  const field = screen.getByTestId('agent-thread-user-message-edit-field');
  await userEvent.clear(field);
  await userEvent.type(field, text);
}

beforeEach(() => {
  registeredAgents = [
    { source: 'registry', id: 'claude', name: 'Claude Agent' },
    { source: 'registry', id: 'codex-acp', name: 'Codex' },
  ];
});

afterEach(() => {
  cleanup();
  prompt.mockClear();
  launchAgentThread.mockClear();
  launchOutcome = 'started';
  heldLaunch = null;
  resumeRejects = false;
  resumeThread.mockClear();
  createThread.mockClear();
  model = null;
  brain = null;
  pageList = null;
});

describe('sent-message actions', () => {
  test('a sent message offers Copy and Edit; an agent reply offers only Copy', () => {
    mountWith([
      userMessage(),
      { kind: 'message', role: 'agent', text: 'here you go', messageId: 'a-0', turn: 1, sentAt: 2 },
    ]);
    expect(screen.getAllByTestId('agent-thread-user-message-actions')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeDefined();
    expect(screen.getByTestId('agent-thread-user-message-edit')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Copy reply' })).toBeDefined();
  });

  test('Copy puts the message text on the clipboard and acknowledges it', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    mountWith([userMessage({ text: 'the exact words I sent' })]);
    await userEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(writeText).toHaveBeenCalledWith('the exact words I sent');
    await waitFor(() =>
      expect(screen.getAllByRole('status').map((node) => node.textContent)).toContain('Copied'),
    );
    vi.unstubAllGlobals();
  });

  test('a sent message carries the time it was sent', () => {
    mountWith([userMessage({ sentAt: Date.now() })]);
    expect(screen.getByTestId('agent-thread-user-message-sent-at').textContent).not.toBe('');
  });

  test('a thread that can take no further sends still offers Copy and Edit', () => {
    mountWith([userMessage()], { status: 'exited' });
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeDefined();
    expect(screen.getByTestId('agent-thread-user-message-edit')).toBeDefined();
  });
});

describe('edit and resend', () => {
  test('the editor opens seeded with the message, and Cancel leaves the turn as it was', async () => {
    mountWith([userMessage({ text: 'explain this to me' })]);
    await startEditing();
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-field') as HTMLTextAreaElement).value,
    ).toBe('explain this to me');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-cancel'));
    expect(screen.queryByTestId('agent-thread-user-message-editor')).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-thread-user-message')).toBeDefined();
  });

  test('closing the editor hands focus back to the Edit button that opened it', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-cancel'));
    expect(document.activeElement).toBe(screen.getByTestId('agent-thread-user-message-edit'));
  });

  test('sending a revision also returns focus to the turn it came from', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('explain this to me, briefly');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    expect(document.activeElement).toBe(screen.getByTestId('agent-thread-user-message-edit'));
  });

  test('Send puts the revision into this conversation as a new turn', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('explain this to me, briefly');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    expect(prompt).toHaveBeenCalledWith('thread-1', 'explain this to me, briefly', undefined);
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('the original turn survives the resend rather than being rewritten', async () => {
    mountWith([userMessage({ text: 'original wording' })]);
    await startEditing();
    await rewriteTo('revised wording');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    expect(screen.getByTestId('rendered-markdown').textContent).toBe('original wording');
  });

  test('an emptied revision has nothing to send, and Send says so', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await userEvent.clear(screen.getByTestId('agent-thread-user-message-edit-field'));
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-send') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(prompt).not.toHaveBeenCalled();
  });

  test("a message's attachments ride the resend", async () => {
    const attachment = {
      kind: 'image' as const,
      name: 'shot.png',
      mimeType: 'image/png',
      data: 'AAAA',
    };
    mountWith([userMessage({ attachments: [attachment] })]);
    await startEditing();
    await rewriteTo('and now the other half');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    expect(prompt).toHaveBeenCalledWith('thread-1', 'and now the other half', [attachment]);
  });
});

describe('a revision is never destroyed by something other than sending it', () => {
  test('a thread that stops accepting sends mid-edit leaves the editor and the words alone', async () => {
    const { rerender } = mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('most of a long revision');

    rerender(<ThreadView info={makeInfo({ status: 'exited' })} />);

    const field = screen.getByTestId('agent-thread-user-message-edit-field');
    expect((field as HTMLTextAreaElement).value).toBe('most of a long revision');
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-send') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test('cancelling an edit on a dead thread hands the row back with Copy on it', async () => {
    const { rerender } = mountWith([userMessage()]);
    await startEditing();
    rerender(<ThreadView info={makeInfo({ status: 'exited' })} />);
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-cancel'));

    expect(screen.getByTestId('agent-thread-user-message-actions')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeDefined();
  });

  test('an archived thread whose resume fails keeps the revision in the field', async () => {
    resumeRejects = true;
    mountWith([userMessage()], { archived: true });
    await startEditing();
    await rewriteTo('words that must survive');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));

    expect(resumeThread).toHaveBeenCalled();
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-field') as HTMLTextAreaElement).value,
    ).toBe('words that must survive');

    await userEvent.click(await screen.findByTestId('agent-thread-resume-fallback-new'));
    const [launchRequest4] = launchAgentThread.mock.calls[0];
    expect(launchAgentThread.mock.calls[0]).toHaveLength(1);
    expect(launchRequest4.agent).toEqual({ source: 'registry', id: 'claude' });
    expect(launchRequest4.prompt ?? null).toEqual(null);
    expect(launchRequest4.documentPath ?? null).toEqual(null);
    expect(launchRequest4.titleHint ?? null).toEqual(null);
    expect(launchRequest4.stageDraft ?? null).toEqual(null);
  });

  test('superseding a notice ahead of an open editor does not remount it away', async () => {
    const notice = {
      kind: 'notice' as const,
      text: 'agent failed to start',
      tone: 'error' as const,
      failure: null,
      attempts: 1,
      superseded: false,
    };
    const message = userMessage();
    const view = mountWith([notice, message] as RenderedItem[]);
    await startEditing();
    await rewriteTo('typed while the notice was still there');

    notice.superseded = true;
    view.rerender(<ThreadView info={makeInfo()} />);

    expect(screen.queryByTestId('agent-thread-notice')).toBeNull();
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-field') as HTMLTextAreaElement).value,
    ).toBe('typed while the notice was still there');
  });
});

describe('discoverability of the newest turn', () => {
  test('the last sent message keeps its actions on screen; earlier ones wait for a hover', () => {
    mountWith([
      userMessage({ text: 'first', messageId: 'user-0' }),
      { kind: 'message', role: 'agent', text: 'reply', messageId: 'a-0', turn: 1, sentAt: 2 },
      userMessage({ text: 'second', messageId: 'user-1' }),
    ]);
    const rows = screen.getAllByTestId('agent-thread-user-message-actions');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.className).toContain('opacity-0');
    expect(rows[1]?.className).not.toContain('opacity-0');
  });
});

describe('a sent attachment chip', () => {
  const testBrain: Brain = { contentDir: '/Users/me/docs', pathSeparator: '/' };

  function attachmentRow(): HTMLElement {
    return screen.getByTestId('agent-thread-user-message-attachments');
  }

  test('a chip for a doc in the project opens that doc', () => {
    brain = testBrain;
    pageList = pageListDouble({ pages: new Set(['guides/setup.md']) });
    mountWith([
      userMessage({ attachments: [{ kind: 'file', path: 'guides/setup.md', name: 'Setup' }] }),
    ]);
    expect(screen.getByRole('link', { name: '@Setup' }).getAttribute('href')).toBe(
      '#/guides/setup.md',
    );
  });

  test('a chip opens its doc before the project location is known', () => {
    pageList = pageListDouble({ pages: new Set(['guides/setup.md']) });
    mountWith([
      userMessage({ attachments: [{ kind: 'file', path: 'guides/setup.md', name: 'Setup' }] }),
    ]);
    expect(screen.getByRole('link', { name: '@Setup' }).getAttribute('href')).toBe(
      '#/guides/setup.md',
    );
  });

  test('a chip opens the doc that was picked, not a same-named doc at the project root', () => {
    brain = testBrain;
    pageList = pageListDouble({ pages: new Set(['intro.md', 'docs/intro.md']) });
    mountWith([
      userMessage({ attachments: [{ kind: 'file', path: 'docs/intro.md', name: 'Intro' }] }),
    ]);
    expect(screen.getByRole('link', { name: '@Intro' }).getAttribute('href')).toBe(
      '#/docs/intro.md',
    );
  });

  test('a dropped .mdx file opens its doc', () => {
    brain = testBrain;
    pageList = pageListDouble({
      pages: new Set(['guides/intro.mdx']),
      pageExtensions: new Map([['guides/intro.mdx', '.mdx']]),
    });
    mountWith([
      userMessage({
        attachments: [{ kind: 'file', path: 'guides/intro.mdx', name: 'intro.mdx' }],
      }),
    ]);
    expect(screen.getByRole('link', { name: '@intro.mdx' }).getAttribute('href')).toBe(
      '#/guides/intro.mdx',
    );
  });

  test('a chip whose doc is gone is not a link, even when another folder has a doc of that name', () => {
    brain = testBrain;
    pageList = pageListDouble({ pages: new Set(['archive/notes.md']) });
    mountWith([
      userMessage({ attachments: [{ kind: 'file', path: 'notes.md', name: 'notes.md' }] }),
    ]);
    expect(within(attachmentRow()).getByText('@notes.md')).toBeDefined();
    expect(within(attachmentRow()).queryByRole('link')).toBeNull();
  });

  test('a chip for a file that is not a doc is not a link, even beside a doc of the same name', () => {
    brain = testBrain;
    pageList = pageListDouble({ pages: new Set(['images/diagram.md']) });
    mountWith([
      userMessage({
        attachments: [{ kind: 'file', path: 'images/diagram.png', name: 'diagram.png' }],
      }),
    ]);
    expect(within(attachmentRow()).getByText('@diagram.png')).toBeDefined();
    expect(within(attachmentRow()).queryByRole('link')).toBeNull();
  });

  test('a folder chip is not a link', () => {
    brain = testBrain;
    pageList = pageListDouble({ pages: new Set(['guides/setup.md']) });
    mountWith([userMessage({ attachments: [{ kind: 'folder', path: 'guides', name: 'guides' }] })]);
    expect(within(attachmentRow()).getByText('@guides')).toBeDefined();
    expect(within(attachmentRow()).queryByRole('link')).toBeNull();
  });

  test('passages sent from Ask AI show as their cards, each note under its own passage, and open where they came from', async () => {
    const quoted = (documentPath: string, markdown: string, note?: string) => ({
      kind: 'blob' as const,
      data: markdown,
      textPayload: true as const,
      mimeType: 'text/markdown',
      name: `${documentPath} (selection)`,
      source: { docName: documentPath, selection: { kind: 'inline' as const, markdown } },
      ...(note === undefined ? {} : { note }),
    });
    onTestFinished(__resetPageListCacheForTests);
    publishListedDocuments(['guides/pricing.md', 'guides/build.md']);
    mountWith([
      userMessage({
        attachments: [
          quoted('guides/pricing.md', 'Plans start at $10.', 'Is this still the price?'),
          quoted('guides/build.md', 'Run the build.'),
        ],
      }),
    ]);

    const cards = within(attachmentRow()).getAllByTestId('agent-thread-user-message-passage');
    expect(cards).toHaveLength(2);
    expect(
      within(attachmentRow()).getByRole('button', {
        name: 'Go to the passage in pricing',
        description: 'Plans start at $10. Is this still the price?',
      }),
    ).toBeDefined();
    const build = within(attachmentRow()).getByRole('button', {
      name: 'Go to the passage in build',
      description: 'Run the build.',
    });
    expect(within(attachmentRow()).queryByRole('button', { name: /^Remove/ })).toBeNull();

    try {
      await userEvent.click(build);
      expect(window.location.hash).toBe('#/guides/build.md');
    } finally {
      window.location.hash = '';
    }
  });

  test('a sent note shows the people and files it mentions as chips, as a comment does', () => {
    mountWith([
      userMessage({
        attachments: [
          {
            kind: 'blob',
            data: 'Plans start at $10.',
            textPayload: true,
            mimeType: 'text/markdown',
            name: 'guides/pricing (selection)',
            source: {
              docName: 'guides/pricing',
              selection: { kind: 'inline', markdown: 'Plans start at $10.' },
            },
            note: 'Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md)',
            noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
          },
        ],
      }),
    ]);

    const card = within(attachmentRow()).getByTestId('agent-thread-user-message-passage');
    expect(
      within(card).getByRole('button', {
        name: 'Go to the passage in pricing',
        description: 'Plans start at $10. Ask Dana Scully about Plan',
      }),
    ).toBeDefined();
    expect(
      card.querySelector('[data-user-mention][data-user-id="usr_7km2xp9qa4ls"]')?.textContent,
    ).toBe('Dana Scully');
    expect(card.querySelector('[data-file-mention="notes/plan.md"]')?.textContent).toBe('Plan');
    expect(within(card).queryByRole('link')).toBeNull();
  });

  test('no chip is a link before the page list has loaded', () => {
    brain = testBrain;
    pageList = pageListDouble({ loading: true });
    mountWith([
      userMessage({ attachments: [{ kind: 'file', path: 'guides/setup.md', name: 'Setup' }] }),
    ]);
    expect(within(attachmentRow()).getByText('@Setup')).toBeDefined();
    expect(within(attachmentRow()).queryByRole('link')).toBeNull();
  });
});

describe('what the edit-and-resend @ picker is told to list first', () => {
  test('the same open doc and attachments the main composer gets', async () => {
    mountWith([
      userMessage({
        attachments: [
          { kind: 'file', path: 'specs/a.md', name: 'a' },
          { kind: 'image', data: 'AAAA', mimeType: 'image/png', name: 'shot.png' },
        ],
      }),
    ]);
    await startEditing();

    const handed = screen
      .getByTestId('agent-thread-user-message-edit-field')
      .getAttribute('data-mention-recency');
    expect(JSON.parse(handed ?? 'null')).toEqual({
      currentPath: 'notes/today.md',
      recentPaths: ['specs/a.md'],
    });
  });
});

expectPageListDoublesToConform('useOptionalPageList');
