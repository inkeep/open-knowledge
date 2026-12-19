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
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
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
  return info;
}

function deliver(info: ThreadInfo, fromSeq: number, events: ThreadEvent[]): void {
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq, events }),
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

const agentSays = (text: string, ts: number): ThreadEvent => ({
  kind: 'session_update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  ts,
});

const agentThinks = (text: string, ts: number): ThreadEvent => ({
  kind: 'session_update',
  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
  ts,
});

const completedToolCall = (toolCallId: string, ts: number): ThreadEvent => ({
  kind: 'session_update',
  update: {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Run tests',
    kind: 'execute',
    status: 'completed',
  },
  ts,
});

const REPLY = 'Here is **the plan**:\n\n- one\n- two';

describe('copying an agent reply', () => {
  test('says "Copied" by the reply and puts its exact Markdown on the clipboard', async () => {
    const write = clipboardAccepts();
    mountThread([userMessage('Plan it', 1), agentSays(REPLY, 2)]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy reply' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-agent-reply-actions')).toHaveTextContent('Copied'),
    );
    expect(write).toHaveBeenCalledWith(REPLY);
  });

  test('a refused copy says it could not copy', async () => {
    clipboardRefuses();
    mountThread([userMessage('Plan it', 1), agentSays(REPLY, 2)]);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy reply' }));

    await vi.waitFor(() =>
      expect(statusIn('agent-thread-agent-reply-actions').textContent).toBe("Couldn't copy"),
    );
  });

  test('offers copy only once the turn has ended', async () => {
    const events: ThreadEvent[] = [
      userMessage('Plan it', 1),
      { kind: 'turn_started', ts: 2 },
      agentSays(REPLY, 3),
    ];
    const info = mountThread(events, { status: 'running' });
    await screen.findByText('the plan');
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull();

    deliver(info, events.length, [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }]);

    expect(await screen.findByRole('button', { name: 'Copy reply' })).toBeVisible();
  });

  test('a turn with tool work between its replies gets one copy, under the last reply, holding every reply', async () => {
    const write = clipboardAccepts();
    mountThread([
      userMessage('Check the tests', 1),
      agentSays('First I ran **the tests**.', 2),
      completedToolCall('tool-1', 3),
      agentThinks('They all passed.', 4),
      agentSays('All **green**.', 5),
    ]);

    const copies = await screen.findAllByRole('button', { name: 'Copy reply' });
    expect(copies).toHaveLength(1);
    const lastReply = screen.getAllByTestId('agent-thread-agent-message').at(-1);
    if (lastReply === undefined) throw new Error('no agent reply');
    await userEvent.click(within(lastReply).getByRole('button', { name: 'Copy reply' }));

    await vi.waitFor(() =>
      expect(write).toHaveBeenCalledWith('First I ran **the tests**.\n\nAll **green**.'),
    );
  });

  test('each turn copies only its own replies', async () => {
    const write = clipboardAccepts();
    mountThread([
      userMessage('Plan it', 1),
      agentSays(REPLY, 2),
      userMessage('Shorter', 3),
      agentSays('One and two.', 4),
    ]);

    const [first, second] = await screen.findAllByRole('button', { name: 'Copy reply' });
    if (first === undefined || second === undefined) throw new Error('expected two copies');
    await userEvent.click(first);
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith(REPLY));
    await userEvent.click(second);

    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith('One and two.'));
  });

  test('no Copy while tool work runs after a reply; once the turn ends, one Copy holds both replies', async () => {
    const write = clipboardAccepts();
    const events: ThreadEvent[] = [
      userMessage('Check the tests', 1),
      { kind: 'turn_started', ts: 2 },
      agentSays('First I ran **the tests**.', 3),
      completedToolCall('tool-1', 4),
    ];
    const info = mountThread(events, { status: 'running' });
    await screen.findByText('the tests');
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull();

    deliver(info, events.length, [
      agentSays('All **green**.', 5),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 6 },
    ]);

    const copies = await screen.findAllByRole('button', { name: 'Copy reply' });
    expect(copies).toHaveLength(1);
    await userEvent.click(copies[0] as HTMLElement);
    await vi.waitFor(() =>
      expect(write).toHaveBeenCalledWith('First I ran **the tests**.\n\nAll **green**.'),
    );
  });

  test('a message sent while the agent works does not split its turn', async () => {
    const write = clipboardAccepts();
    const events: ThreadEvent[] = [
      userMessage('Plan it', 1),
      { kind: 'turn_started', ts: 2 },
      agentSays('First part.', 3),
      userMessage('Also cover testing', 4),
      agentSays('Second part.', 5),
    ];
    const info = mountThread(events, { status: 'running' });
    await screen.findByText('Second part.');
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull();

    deliver(info, events.length, [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 6 }]);

    const copies = await screen.findAllByRole('button', { name: 'Copy reply' });
    expect(copies).toHaveLength(1);
    await userEvent.click(copies[0] as HTMLElement);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('First part.\n\nSecond part.'));
  });

  test('a resent prompt keeps the earlier answer copyable and copies only its own reply', async () => {
    const write = clipboardAccepts();
    const events: ThreadEvent[] = [
      userMessage('Plan it', 1),
      { kind: 'turn_started', ts: 2 },
      agentSays(REPLY, 3),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
      { kind: 'user_message', content: 'Plan it', resendOfSeq: 0, ts: 5 },
      { kind: 'turn_started', ts: 6 },
      agentSays('A new plan.', 7),
    ];
    const info = mountThread(events, { status: 'running' });
    await screen.findByText('A new plan.');
    const earlier = await screen.findAllByRole('button', { name: 'Copy reply' });
    expect(earlier).toHaveLength(1);

    deliver(info, events.length, [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 8 }]);

    await vi.waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Copy reply' })).toHaveLength(2),
    );
    const [, latest] = screen.getAllByRole('button', { name: 'Copy reply' });
    await userEvent.click(latest as HTMLElement);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('A new plan.'));
  });

  test('the copy icon is hidden until the reply is hovered', async () => {
    clipboardAccepts();
    mountThread([userMessage('Plan it', 1), agentSays(REPLY, 2)]);
    await userEvent.hover(screen.getByTestId('elsewhere'));
    const copy = await screen.findByRole('button', { name: 'Copy reply' });
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(0));

    await userEvent.hover(screen.getByText('the plan'));

    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
  });
});

describe('the time an agent reply arrived', () => {
  const REPLY_TIME = 'agent-thread-agent-reply-sent-at';
  const at = (seconds: number) => Date.parse('2026-12-01T09:00:00.000Z') + seconds * 1000;
  const replyTimes = () =>
    screen.getAllByTestId(REPLY_TIME).map((time) => time.getAttribute('datetime'));

  test.each([
    ['a minute ago', 60_000],
    ['three days ago', 3 * 86_400_000],
    ['thirty days ago', 30 * 86_400_000],
  ])(
    'a reply from %s shows its time next to Copy the way a user message from then does',
    async (_age, age) => {
      const sent = Date.now() - age;
      mountThread([userMessage('Plan it', sent), agentSays(REPLY, sent)]);

      const actions = await screen.findByTestId('agent-thread-agent-reply-actions');
      const replyTime = within(actions).getByTestId(REPLY_TIME);
      const userTime = screen.getByTestId('agent-thread-user-message-sent-at');
      expect(replyTime.getAttribute('datetime')).toBe(new Date(sent).toISOString());
      expect(replyTime.textContent).not.toBe('');
      expect(replyTime.textContent).toBe(userTime.textContent);
      expect(replyTime.getAttribute('title')).not.toBeNull();
      expect(replyTime.getAttribute('title')).toBe(userTime.getAttribute('title'));
    },
  );

  test('a turn shows one time, when its last reply finished arriving', async () => {
    mountThread([
      userMessage('Check the tests', at(0)),
      { kind: 'turn_started', ts: at(1) },
      agentSays('First I ran **the tests**.', at(10)),
      completedToolCall('tool-1', at(20)),
      agentSays('All ', at(30)),
      agentSays('**green**.', at(40)),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: at(50) },
    ]);

    await screen.findByRole('button', { name: 'Copy reply' });
    expect(replyTimes()).toEqual(['2026-12-01T09:00:40.000Z']);
  });

  test('no time while the turn is open; it appears with Copy when the turn ends', async () => {
    const events: ThreadEvent[] = [
      userMessage('Plan it', at(0)),
      { kind: 'turn_started', ts: at(1) },
      agentSays(REPLY, at(5)),
    ];
    const info = mountThread(events, { status: 'running' });
    await screen.findByText('the plan');
    expect(screen.queryByTestId(REPLY_TIME)).toBeNull();

    deliver(info, events.length, [{ kind: 'turn_ended', stopReason: 'end_turn', ts: at(9) }]);

    const actions = await screen.findByTestId('agent-thread-agent-reply-actions');
    expect(within(actions).getByRole('button', { name: 'Copy reply' })).toBeVisible();
    expect(within(actions).getByTestId(REPLY_TIME).getAttribute('datetime')).toBe(
      '2026-12-01T09:00:05.000Z',
    );
  });

  test('the time is hidden and shown on hover together with Copy', async () => {
    mountThread([userMessage('Plan it', at(0)), agentSays(REPLY, at(5))]);
    await userEvent.hover(screen.getByTestId('elsewhere'));
    const time = await screen.findByTestId(REPLY_TIME);
    const copy = screen.getByRole('button', { name: 'Copy reply' });
    await vi.waitFor(() => expect([shownOpacity(time), shownOpacity(copy)]).toEqual([0, 0]));

    await userEvent.hover(screen.getByText('the plan'));

    await vi.waitFor(() => expect([shownOpacity(time), shownOpacity(copy)]).toEqual([1, 1]));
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
