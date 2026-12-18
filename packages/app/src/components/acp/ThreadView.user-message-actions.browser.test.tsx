import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { PageList } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { RenderedItem, ThreadRenderModel } from '@/lib/acp/thread-event-model';
import type { Brain } from '@/lib/brain-paths';
import { i18n } from '@/lib/i18n';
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
function holdNextLaunch(): void {
  let release!: () => void;
  const promise = new Promise<'started' | 'deduped' | 'failed'>((resolve) => {
    release = () => resolve(launchOutcome);
  });
  heldLaunch = { promise, settle: release };
}
const launchAgentThread = vi.fn<typeof import('@/lib/acp/launch-agent-thread').launchAgentThread>(
  () => heldLaunch?.promise ?? Promise.resolve(launchOutcome),
);
const toastError = vi.fn((_message: string) => {});
const resumeThread = vi.fn((..._args: unknown[]) => {});
const createThread = vi.fn((_args: { prompt?: string }) => {});
let resumeRejects = false;
let registeredAgents: readonly {
  source: 'registry' | 'custom';
  id: string;
  name: string;
}[] = [];

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return {
    ...actual,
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
  };
});

vi.doMock('@/lib/acp/launch-agent-thread', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/launch-agent-thread')>();
  return {
    ...actual,
    launchAgentThread,
    hasInflightThreadLaunch: () => false,
  };
});

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => registeredAgents,
    useDefaultRegisteredAgent: () => null,
    registerAgent: () => {},
    pickEffectiveDefaultAgent: () => null,
  };
});

vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string') toastError(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({ systemProvider: null, activePath: 'notes/today' }),
    useOptionalDocumentContext: () => ({ systemProvider: null, activePath: 'notes/today' }),
  };
});

let brain: Brain | null = null;
let pageList: PageList | null = null;

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => brain,
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => pageList,
  };
});

vi.doMock('@/components/acp/AgentMarkdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/AgentMarkdown')>();
  return {
    ...actual,
    AgentMarkdown: ({ text }: { text: string }) => (
      <div data-testid="rendered-markdown">{text}</div>
    ),
  };
});

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: MockComposerMentionInput,
  };
});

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
  toast.clearAll();
  toastError.mockClear();
  launchOutcome = 'started';
  heldLaunch = null;
  resumeRejects = false;
  resumeThread.mockClear();
  createThread.mockClear();
  model = null;
  brain = null;
  pageList = null;
});

describe('sending a revision somewhere else', () => {
  async function openSendMenu(): Promise<void> {
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
  }

  test('the menu offers this conversation, a new one, and each other agent', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await openSendMenu();
    expect(await screen.findByTestId('agent-thread-send-target-this-thread')).toBeDefined();
    expect(screen.getByTestId('agent-thread-send-target-new-thread')).toBeDefined();
    expect(screen.getByTestId('agent-thread-send-target-agent-registry:codex-acp')).toBeDefined();
    expect(screen.queryByTestId('agent-thread-send-target-agent-registry:claude')).toBeNull();
  });

  test('a new chat runs the revision on a fresh thread with this thread’s agent', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('try again from scratch');
    await openSendMenu();
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));
    const [launchRequest1] = launchAgentThread.mock.calls[0];
    expect(launchAgentThread.mock.calls[0]).toHaveLength(1);
    expect(launchRequest1.agent).toEqual({ source: 'registry', id: 'claude' });
    expect(launchRequest1.prompt ?? null).toEqual('try again from scratch');
    expect(launchRequest1.documentPath ?? null).toEqual(null);
    expect(launchRequest1.titleHint ?? null).toEqual(null);
    expect(launchRequest1.stageDraft ?? null).toEqual(null);
    expect(launchRequest1.attachments).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  test('picking a different agent starts that agent on the revision', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('second opinion please');
    await openSendMenu();
    await userEvent.click(
      await screen.findByTestId('agent-thread-send-target-agent-registry:codex-acp'),
    );
    const [launchRequest2] = launchAgentThread.mock.calls[0];
    expect(launchAgentThread.mock.calls[0]).toHaveLength(1);
    expect(launchRequest2.agent).toEqual({ source: 'registry', id: 'codex-acp' });
    expect(launchRequest2.prompt ?? null).toEqual('second opinion please');
    expect(launchRequest2.documentPath ?? null).toEqual(null);
    expect(launchRequest2.titleHint ?? null).toEqual(null);
    expect(launchRequest2.stageDraft ?? null).toEqual(null);
    expect(launchRequest2.attachments).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  test('a thread whose agent is the only one registered still offers a new chat', async () => {
    registeredAgents = [{ source: 'registry', id: 'claude', name: 'Claude Agent' }];
    mountWith([userMessage()]);
    await startEditing();
    await openSendMenu();
    expect(await screen.findByTestId('agent-thread-send-target-new-thread')).toBeDefined();
  });

  test('attachments follow the revision into a new chat', async () => {
    const attachment = {
      kind: 'image' as const,
      name: 'shot.png',
      mimeType: 'image/png',
      data: 'AAAA',
    };
    mountWith([userMessage({ attachments: [attachment] })]);
    await startEditing();
    await rewriteTo('what do you make of this');
    await openSendMenu();
    await userEvent.click(
      await screen.findByTestId('agent-thread-send-target-agent-registry:codex-acp'),
    );
    const [launchRequest3] = launchAgentThread.mock.calls[0];
    expect(launchAgentThread.mock.calls[0]).toHaveLength(1);
    expect(launchRequest3.agent).toEqual({ source: 'registry', id: 'codex-acp' });
    expect(launchRequest3.prompt ?? null).toEqual('what do you make of this');
    expect(launchRequest3.documentPath ?? null).toEqual(null);
    expect(launchRequest3.titleHint ?? null).toEqual(null);
    expect(launchRequest3.stageDraft ?? null).toEqual(null);
    expect(launchRequest3.attachments).toEqual([attachment]);
  });
});

describe('a revision is never destroyed by something other than sending it', () => {
  test('a launch the dedup guard swallows keeps the editor open and says so', async () => {
    launchOutcome = 'deduped';
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('the only copy of this text');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-field') as HTMLTextAreaElement).value,
    ).toBe('the only copy of this text');
    expect(
      within(screen.getByTestId('agent-thread-user-message-editor'))
        .queryAllByRole('status')
        .map((node) => node.textContent),
    ).not.toContain('Sending…');
  });

  test('a send in flight holds the field shut against a second dispatch', async () => {
    holdNextLaunch();
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('one send only');

    const editorRegions = (): HTMLElement[] =>
      within(screen.getByTestId('agent-thread-user-message-editor')).queryAllByRole('status');
    expect(editorRegions()).toHaveLength(1);
    const statusRegion = editorRegions()[0];
    expect(statusRegion?.textContent).toBe('');

    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));

    const sendButton = screen.getByTestId(
      'agent-thread-user-message-edit-send',
    ) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    expect(sendButton.getAttribute('aria-busy')).toBe('true');
    await userEvent.type(screen.getByTestId('agent-thread-user-message-edit-field'), '{Enter}');
    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();

    expect(statusRegion?.textContent).toBe('Sending…');

    await act(async () => {
      heldLaunch?.settle();
    });
    expect(screen.queryByTestId('agent-thread-user-message-editor')).toBeNull();
  });

  test('a send the user gave up on cannot delete the revision they typed next', async () => {
    holdNextLaunch();
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('revision A');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));

    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-cancel'));
    await startEditing();
    await rewriteTo('revision B');

    await act(async () => {
      heldLaunch?.settle();
    });

    expect(screen.queryByTestId('agent-thread-user-message-editor')).not.toBeNull();
    expect(
      (screen.getByTestId('agent-thread-user-message-edit-field') as HTMLTextAreaElement).value,
    ).toBe('revision B');
  });

  test('a new chat does not pull focus back to the turn that was left behind', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('off to someone else');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-thread-user-message-edit'));
  });

  test('a launch that starts closes the editor', async () => {
    mountWith([userMessage()]);
    await startEditing();
    await rewriteTo('off it goes');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(await screen.findByTestId('agent-thread-send-target-new-thread'));

    await waitFor(() =>
      expect(screen.queryByTestId('agent-thread-user-message-editor')).toBeNull(),
    );
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('a dead thread keeps the destinations that do not need it', () => {
  test('the other-agent destination still sends from an exited thread', async () => {
    mountWith([userMessage()], { status: 'exited' });
    await startEditing();
    await rewriteTo('the agent here crashed, you try');
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));
    await userEvent.click(
      await screen.findByTestId('agent-thread-send-target-agent-registry:codex-acp'),
    );

    const [launchRequest5] = launchAgentThread.mock.calls[0];
    expect(launchAgentThread.mock.calls[0]).toHaveLength(1);
    expect(launchRequest5.agent).toEqual({ source: 'registry', id: 'codex-acp' });
    expect(launchRequest5.prompt ?? null).toEqual('the agent here crashed, you try');
    expect(launchRequest5.documentPath ?? null).toEqual(null);
    expect(launchRequest5.titleHint ?? null).toEqual(null);
    expect(launchRequest5.stageDraft ?? null).toEqual(null);
    expect(launchRequest5.attachments).toEqual([]);
  });

  test('only the same-thread destination is withdrawn', async () => {
    mountWith([userMessage()], { status: 'exited' });
    await startEditing();
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send-menu'));

    expect(
      (await screen.findByTestId('agent-thread-send-target-this-thread')).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
    expect(screen.getByTestId('agent-thread-send-target-new-thread')).toBeDefined();
  });
});
