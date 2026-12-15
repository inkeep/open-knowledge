import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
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
    useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
    useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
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

afterEach(() => {
  cleanup();
  setConfigOption.mockClear();
  setMode.mockClear();
  model = null;
});

describe('ThreadView agent settings', () => {
  test('a live thread carries no archived hint', async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: /^Agent settings/ });
    expect(trigger.getAttribute('aria-label')).not.toMatch(/pick this conversation back up/);
    await userEvent.click(trigger);
    expect(await screen.findByTestId('agent-thread-config-model')).toBeTruthy();
    expect(screen.queryByTestId('agent-thread-settings-archived-hint')).toBeNull();
  });

  test('a pick lands on a real pointer press, not just a synthetic click', async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
        })}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
    await userEvent.click(await screen.findByTestId('agent-thread-config-model'));
    await userEvent.click(await screen.findByTestId('agent-thread-config-option-opus'));

    expect(setConfigOption).toHaveBeenCalledWith('thread-1', 'model', 'opus');
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-thread-composer'));
  });

  test('an archived thread keeps the menu usable and says when a pick lands', async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'exited',
          archived: true,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Agent settings/ });
    expect(trigger.getAttribute('aria-label')).toMatch(/pick this conversation back up/);

    await userEvent.click(trigger);
    expect(await screen.findByTestId('agent-thread-settings-archived-hint')).toBeTruthy();

    await userEvent.click(screen.getByTestId('agent-thread-config-model'));
    await userEvent.click(await screen.findByTestId('agent-thread-config-option-opus'));
    expect(setConfigOption).toHaveBeenCalledWith('thread-1', 'model', 'opus');
  });
});

describe('ThreadView agent settings (modes)', () => {
  test('includes the legacy ACP mode selector when no mode config option is advertised', async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          modes: {
            currentModeId: 'code',
            availableModes: [
              { id: 'ask', name: 'Ask' },
              { id: 'code', name: 'Code' },
            ],
          },
        })}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
    await userEvent.click(await screen.findByTestId('agent-thread-config-legacy-mode'));
    await userEvent.click(await screen.findByTestId('agent-thread-config-option-ask'));
    expect(setMode).toHaveBeenCalledWith('thread-1', 'ask');
  });
});

describe('ThreadView config value hints', () => {
  test("a bare adapter 'Default' resolves via the hint table on the row and in the flyout", async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' },
          configOptions: [
            {
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        })}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
    const effortRow = await screen.findByTestId('agent-thread-config-effort');
    expect(effortRow.textContent).toContain("Model's default effort");

    await userEvent.click(effortRow);
    const entry = await screen.findByTestId('agent-thread-config-option-default');
    expect(entry.textContent).toBe('Default');
    expect(entry.getAttribute('title')).toBe("Model's default effort");
  });
});
