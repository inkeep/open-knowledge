import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ThreadRenderModel } from '@/lib/acp/thread-event-model';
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
const setConfigOption = vi.fn(
  async (_threadId: string, _configId: string, _value: string | boolean) => false,
);
const setMode = vi.fn(async (_threadId: string, _modeId: string) => false);

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return {
    ...actual,
    getAgentThreadClient: () => ({
      respondPermission: () => {},
      respondRuntimeConsent: () => {},
      cancel: () => {},
      prompt: () => {},
      promptAndConfirm: async () => ({ kind: 'accepted' }),
      steer: () => {},
      steerAndConfirm: async () => ({ kind: 'accepted' }),
      editQueued: async () => {},
      holdQueued: () => {},
      removeQueued: () => {},
      sendQueuedNow: () => {},
      setMode,
      setConfigOption,
      closeThread: () => {},
      createThread: async () => ({ threadId: 'thread-2' }),
      resumeThread: async () => {},
      retryThread: async () => makeInfo({ status: 'ready' }),
      terminalAuthLaunch: async () => {
        throw new Error('unused');
      },
      authenticateThread: async () => {},
      getThread: () => null,
      subscribe: () => () => {},
    }),
    useAgentThread: () => ({ info: undefined, events: [], lastSeq: 5, replayThroughSeq: 5 }),
    useAgentThreadModel: () => model,
    useAgentThreadDeliversOpenFile: () => false,
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({ systemProvider: null, activePath: null }),
    useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => null,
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
    status: 'running',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: false,
    ...overrides,
  };
}

function makeModel(overrides?: Partial<ThreadRenderModel>): ThreadRenderModel {
  return {
    items: [],
    plan: [],
    turnActive: true,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  setConfigOption.mockClear();
  setMode.mockClear();
  model = null;
});

describe('ThreadView attachment disclosure', () => {
  test('a references-only agent explains that behavior in the add menu', async () => {
    model = makeModel({ turnActive: false });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          promptCapabilities: { embeddedContext: false },
        })}
      />,
    );

    await userEvent.click(screen.getByTestId('agent-thread-add-to-prompt'));

    expect(
      (
        await screen.findByRole('menuitem', {
          name: 'Attach files · brain files as references',
        })
      ).textContent,
    ).toBe('Attach files · brain files as references');
  });

  test('an embedding-capable agent keeps the file option concise', async () => {
    model = makeModel({ turnActive: false });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          promptCapabilities: { embeddedContext: true },
        })}
      />,
    );

    await userEvent.click(screen.getByTestId('agent-thread-add-to-prompt'));

    expect((await screen.findByRole('menuitem', { name: 'Attach files' })).textContent).toBe(
      'Attach files',
    );
  });

  test('unknown capabilities do not flash a references-only claim during handshake', async () => {
    model = makeModel({ turnActive: false });
    render(<ThreadView info={makeInfo({ status: 'ready', promptCapabilities: null })} />);

    await userEvent.click(screen.getByTestId('agent-thread-add-to-prompt'));

    expect((await screen.findByRole('menuitem', { name: 'Attach files' })).textContent).toBe(
      'Attach files',
    );
  });
});

describe('ThreadView retry', () => {
  test('an exiting agent closes the add menu and moves focus to settings', async () => {
    model = makeModel({ turnActive: false, items: [] });
    const view = render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    await userEvent.click(screen.getByTestId('agent-thread-add-to-prompt'));
    expect(await screen.findByRole('menuitem', { name: 'Attach files' })).toBeDefined();

    view.rerender(<ThreadView info={makeInfo({ status: 'exited' })} />);

    expect(screen.getByTestId('agent-thread-composer').hasAttribute('disabled')).toBe(true);
    const addMenu = screen.getByTestId('agent-thread-add-to-prompt');
    expect(addMenu.hasAttribute('disabled')).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: 'Attach files' })).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('agent-thread-settings'));
    });

    view.rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);
    expect(screen.queryByRole('menuitem', { name: 'Attach files' })).toBeNull();
  });
});

describe('ACP composer placeholder', () => {
  test('offers Commands in the shared add menu only when the agent reports commands', async () => {
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    await screen.findByRole('menuitem', { name: 'Mention a page' });
    expect(screen.queryByRole('menuitem', { name: 'Commands' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    rerender(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          availableCommands: [{ name: 'review', description: 'Review the diff' }],
        })}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));

    expect(await screen.findByRole('menuitem', { name: 'Commands' })).toBeDefined();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.type(screen.getByRole('textbox', { name: 'Message Claude' }), 'draft');
    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));

    await screen.findByRole('menuitem', { name: 'Mention a page' });
    expect(screen.queryByRole('menuitem', { name: 'Commands' })).toBeNull();
  });
});
