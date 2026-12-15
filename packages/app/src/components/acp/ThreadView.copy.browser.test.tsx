import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import {
  advanceTime,
  clickAndFlush,
  transitionsSettled,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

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
  vi.restoreAllMocks();
});

function mountThread(events: ThreadEvent[], overrides: Partial<ThreadInfo> = {}) {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: `copy-${crypto.randomUUID()}`,
    agent: { id: 'echo', source: 'custom', name: 'Echo' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: events.length - 1,
    modes: null,
    configOptions: null,
    ...overrides,
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://copy-controls/collab/thread');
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
      <div data-testid="elsewhere" className="fixed right-0 bottom-0 size-8" />
    </I18nProvider>,
  );
}

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function shownOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

function shownInstruction(container: Element): Element | undefined {
  return Array.from(container.querySelectorAll('*')).find(
    (element) =>
      MANUAL_COPY_INSTRUCTION.test(element.textContent ?? '') &&
      element.getBoundingClientRect().height > 1 &&
      shownOpacity(element) === 1,
  );
}

function statusIn(testId: string, index = 0) {
  const region = screen.getAllByTestId(testId)[index];
  if (region === undefined) throw new Error(`no ${testId} at ${index}`);
  return within(region).getByRole('status');
}

const userMessage = (content: string, ts: number): ThreadEvent => ({
  kind: 'user_message',
  content,
  ts,
});

const failedToolCall = (text: string): ThreadEvent => ({
  kind: 'session_update',
  update: {
    sessionUpdate: 'tool_call',
    toolCallId: 'tool-1',
    title: 'Run tests',
    kind: 'execute',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text } }],
  },
  ts: 3,
});

const signIn = (code: string) => {
  const events: ThreadEvent[] = [
    {
      kind: 'status',
      status: 'auth_required',
      failure: { reason: 'auth-required', authMethods: [{ id: 'device', name: 'Device code' }] },
      ts: 1,
    },
  ];
  return {
    events,
    info: {
      status: 'authenticating' as const,
      signInOutput: [`[acp/auth] Enter this code in your browser: ${code}`],
    },
  };
};

describe('copying your own message in an agent thread', () => {
  test('says "Copied" by the message and puts its exact text on the clipboard', async () => {
    const write = clipboardAccepts();
    mountThread([userMessage('Summarize **the launch plan**', 1)]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy message' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-user-message-actions')).toHaveTextContent('Copied'),
    );
    expect(write).toHaveBeenCalledWith('Summarize **the launch plan**');
  });

  test('a refused copy says it could not copy', async () => {
    clipboardRefuses();
    mountThread([userMessage('Summarize the launch plan', 1)]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy message' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-user-message-actions').textContent).toBe("Couldn't copy"),
    );
  });

  test('an earlier message shows its copy icon on hover and keeps it shown while "Copied" lasts', async () => {
    clipboardAccepts();
    mountThread([userMessage('First question', 1), userMessage('Second question', 2)]);
    await userEvent.hover(screen.getByTestId('elsewhere'));
    const [earlier] = await screen.findAllByRole('button', { name: 'Copy message' });
    if (earlier === undefined) throw new Error('no copy button on the earlier message');
    await vi.waitFor(() => expect(shownOpacity(earlier)).toBe(0));

    await userEvent.hover(screen.getByText('First question'));
    await vi.waitFor(() => expect(shownOpacity(earlier)).toBe(1));
    useControlledTime();
    await clickAndFlush(earlier);
    const status = statusIn('agent-thread-user-message-actions', 0);
    expect(status).toHaveTextContent('Copied');
    await userEvent.hover(screen.getByTestId('elsewhere'));
    await transitionsSettled();

    expect(status).toHaveTextContent('Copied');
    expect(shownOpacity(earlier)).toBe(1);
    await advanceTime(1500);
    expect(status.textContent).toBe('');
    await transitionsSettled();
    expect(shownOpacity(earlier)).toBe(0);
  });
});

describe('copying a failed tool call', () => {
  test('says "Copied" by the error and puts the raw error on the clipboard', async () => {
    const write = clipboardAccepts();
    mountThread([userMessage('Run the tests', 1), failedToolCall('Error: exit code 2')]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy error' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-tool-failure-help')).toHaveTextContent('Copied'),
    );
    expect(write).toHaveBeenCalledWith('Error: exit code 2');
  });

  test('a refused copy says it could not copy', async () => {
    clipboardRefuses();
    mountThread([userMessage('Run the tests', 1), failedToolCall('Error: exit code 2')]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy error' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-tool-failure-help').textContent).toBe("Couldn't copy"),
    );
  });
});

describe('copying the agent sign-in code', () => {
  test('says "Copied" at the code and puts the code on the clipboard', async () => {
    const write = clipboardAccepts();
    const { events, info } = signIn('CRQT-NXNT');
    mountThread(events, info);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy the code CRQT-NXNT' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-sign-in-output')).toHaveTextContent('Copied'),
    );
    expect(write).toHaveBeenCalledWith('CRQT-NXNT');
  });

  test('a refused copy selects the code and says under it how to copy it by hand', async () => {
    clipboardRefuses();
    const { events, info } = signIn('CRQT-NXNT');
    mountThread(events, info);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy the code CRQT-NXNT' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-sign-in-output')).toMatchTextContent(MANUAL_COPY_INSTRUCTION),
    );
    expect(window.getSelection()?.toString()).toBe('CRQT-NXNT');
    expect(shownInstruction(screen.getByTestId('agent-thread-sign-in-output'))).toBeDefined();
  });
});
