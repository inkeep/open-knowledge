import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import {
  connectThreads,
  echoThread,
  framesOf,
  mountThread,
  receive,
  renderThread,
  resetThreadView,
} from './thread-view-socket.test-helper';
import { thinkingStatusLines } from './working-status';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

const NOW = new Date('2026-12-17T12:00:00Z').getTime();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
});

afterEach(resetThreadView);

function turnStartedAt(ts: number): ThreadEvent[] {
  return [
    { kind: 'user_message', content: 'Run the grid', ts: ts - 1 },
    { kind: 'turn_started', ts },
  ];
}

function workingRow(): HTMLElement {
  return screen.getByTestId('agent-thread-working');
}

function activityText(): HTMLElement {
  const lines = thinkingStatusLines();
  return within(workingRow()).getByText((text) => lines.includes(text));
}

function runningCommand(toolCallId: string, title: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind: 'execute',
      status: 'in_progress',
    },
    ts,
  };
}

function statusLine(text: string): HTMLElement {
  return within(workingRow()).getByText(text, { normalizer: (raw) => raw });
}

async function tick(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
}

test('a running turn shows how long it has been working', () => {
  mountThread(echoThread({ status: 'running' }), turnStartedAt(NOW - 192_000));

  expect(workingRow().textContent).toContain('Working for 3m 12s');
});

test('the time advances each second while the activity text stays put', async () => {
  mountThread(echoThread({ status: 'running' }), turnStartedAt(NOW - 192_000));
  const activity = activityText();

  await tick();

  expect(workingRow().textContent).toContain('Working for 3m 13s');
  expect(activity.isConnected).toBe(true);
  expect(activityText()).toBe(activity);
});

test('a turn stamped later than the device clock reads as zero, never negative', () => {
  mountThread(echoThread({ status: 'running' }), turnStartedAt(NOW + 5_000));

  expect(workingRow().textContent).toContain('Working for 0s');
});

test('a new turn counts from its own start, not the earlier turn', async () => {
  const info = echoThread({ status: 'running' });
  const first = turnStartedAt(NOW - 600_000);
  mountThread(info, first);
  expect(workingRow().textContent).toContain('Working for 10m 0s');

  vi.setSystemTime(NOW + 3_000);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: first.length,
    events: [
      { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW + 500 },
      { kind: 'user_message', content: 'Use the small grid instead', ts: NOW + 800 },
      { kind: 'turn_started', ts: NOW + 1_000 },
    ],
  });

  expect(workingRow().textContent).toContain('Working for 2s');
});

test('the working row goes away when the turn ends', async () => {
  const info = echoThread({ status: 'running' });
  const events = turnStartedAt(NOW - 10_000);
  mountThread(info, events);
  expect(workingRow().textContent).toContain('Working for 10s');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW },
      { kind: 'status', status: 'ready', ts: NOW },
    ],
  });

  expect(screen.queryByTestId('agent-thread-working')).toBeNull();
});

test('each tick rewrites the timer text in place, adding no node to the transcript log and no text to a status region', async () => {
  const read = recordLiveRegions();
  mountThread(echoThread({ status: 'running' }), turnStartedAt(NOW - 192_000));
  const log = workingRow().closest('[role="log"]');
  if (log === null) throw new Error('Expected the working row inside the transcript log');
  expect(log.getAttribute('aria-relevant')).toBe('additions');
  const added: Node[] = [];
  const rewritten: Node[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') added.push(...record.addedNodes);
      else rewritten.push(record.target);
    }
  });
  observer.observe(log, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());

  await tick();
  await tick();

  expect(within(workingRow()).getByRole('timer').textContent).toBe('Working for 3m 14s');
  expect(rewritten.map((node) => node.textContent)).toContain('Working for 3m 14s');
  expect(added).toEqual([]);
  const announced = read()
    .filter(({ element }) => element.getAttribute('role') === 'status')
    .map(({ state }) => state.text);
  expect(announced).toContain('The agent is working');
  expect(announced.filter((text) => text.includes('Working for'))).toEqual([]);
});

test('a long quiet command keeps the timer and shows no stall warning', () => {
  mountThread(echoThread({ status: 'running', stalledSince: NOW - 4 * 60_000 }), [
    ...turnStartedAt(NOW - 300_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grid',
        title: 'bash ./antigravity-run/run-grid.sh',
        kind: 'execute',
        status: 'in_progress',
      },
      ts: NOW - 290_000,
    },
  ]);

  expect(workingRow().textContent).toContain('Working for 5m 0s');
  expect(document.body.textContent).not.toContain('Nothing from');
});

test('waiting for approval shows the approval row with no elapsed time', () => {
  mountThread(echoThread({ status: 'awaiting_permission' }), turnStartedAt(NOW - 192_000));

  expect(screen.getByTestId('agent-thread-awaiting-permission').textContent).toContain(
    'Waiting for your approval',
  );
  expect(document.body.textContent).not.toContain('Working for');
});

test('a running command is named in the working row beside the elapsed time', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 290_000),
  ]);

  expect(statusLine('bash ./antigravity-run/run-grid.sh').isConnected).toBe(true);
  expect(workingRow().textContent).toContain('Working for 5m 0s');
});

test('with two commands running, the row names the latest one', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    runningCommand('build', 'pnpm build', NOW - 290_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 280_000),
  ]);

  expect(statusLine('bash ./antigravity-run/run-grid.sh').isConnected).toBe(true);
  expect(workingRow().textContent).not.toContain('pnpm build');
});

test('the row returns to a thinking line when the command finishes', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStartedAt(NOW - 300_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 290_000),
  ];
  mountThread(info, events);
  expect(statusLine('bash ./antigravity-run/run-grid.sh').isConnected).toBe(true);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      {
        kind: 'session_update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'grid', status: 'completed' },
        ts: NOW,
      },
    ],
  });

  expect(activityText().isConnected).toBe(true);
  expect(workingRow().textContent).not.toContain('bash ./antigravity-run/run-grid.sh');
  expect(workingRow().textContent).toContain('Working for 5m 0s');
});

test('a command from an earlier turn that reports running again is not named beside the new turn', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 600_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 590_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 500_000 },
    ...turnStartedAt(NOW - 60_000),
    {
      kind: 'session_update',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'grid', status: 'in_progress' },
      ts: NOW - 30_000,
    },
  ]);

  expect(activityText().isConnected).toBe(true);
  expect(workingRow().textContent).not.toContain('bash ./antigravity-run/run-grid.sh');
  expect(workingRow().textContent).toContain('Working for 1m 0s');
});

test('a command started in the new turn is named after an earlier stopped turn', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 600_000),
    runningCommand('build', 'pnpm build', NOW - 590_000),
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW - 500_000 },
    ...turnStartedAt(NOW - 60_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 30_000),
  ]);

  expect(statusLine('bash ./antigravity-run/run-grid.sh').isConnected).toBe(true);
  expect(workingRow().textContent).not.toContain('pnpm build');
});

test('Stop shows Stopping… even while a command runs', async () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    runningCommand('grid', 'bash ./antigravity-run/run-grid.sh', NOW - 290_000),
  ]);
  expect(statusLine('bash ./antigravity-run/run-grid.sh').isConnected).toBe(true);

  await act(async () => screen.getByTestId('agent-thread-cancel').click());

  expect(framesOf('cancel')).toHaveLength(1);
  expect(statusLine('Stopping…').isConnected).toBe(true);
  expect(workingRow().textContent).not.toContain('bash ./antigravity-run/run-grid.sh');
  expect(workingRow().textContent).toContain('Working for 5m 0s');
});

test('a long multi-line command stays on one line and keeps the time in view', () => {
  const title = `bash -lc "${'x'.repeat(400)}"\necho done`;
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    runningCommand('long', title, NOW - 290_000),
  ]);
  const status = statusLine(title);
  const timer = within(workingRow()).getByRole('timer');

  expect(
    Math.abs(status.getBoundingClientRect().height - timer.getBoundingClientRect().height),
  ).toBeLessThanOrEqual(1);
  expect(status.scrollWidth).toBeGreaterThan(status.clientWidth);
  expect(timer.scrollWidth).toBeLessThanOrEqual(timer.clientWidth);
  expect(timer.getBoundingClientRect().right).toBeLessThanOrEqual(
    workingRow().getBoundingClientRect().right + 0.5,
  );
});

function mountInChatPanel(info: ThreadInfo, events: ThreadEvent[]): void {
  connectThreads([info]);
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
  );
  renderThread(info.threadId, true, undefined, { height: 600, width: 335 });
}

test('a running bash call shows its command beside its name, cut off in the chat panel, with the time in view', () => {
  mountInChatPanel(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grid',
        title: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: {
          command: 'pnpm test -- --run src/grid --reporter=verbose --coverage.enabled=false',
        },
      },
      ts: NOW - 290_000,
    },
  ]);
  const name = statusLine('bash');
  const command = statusLine('pnpm test -- --run src/grid --reporter=verbose --coverage.en…');
  const timer = within(workingRow()).getByRole('timer');

  expect(
    Math.abs(command.getBoundingClientRect().top - name.getBoundingClientRect().top),
  ).toBeLessThanOrEqual(1);
  expect(command.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    name.getBoundingClientRect().right,
  );
  expect(command.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(command.scrollWidth).toBeGreaterThan(command.clientWidth);
  expect(timer.textContent).toBe('Working for 5m 0s');
  expect(timer.scrollWidth).toBeLessThanOrEqual(timer.clientWidth);
  expect(timer.getBoundingClientRect().right).toBeLessThanOrEqual(
    workingRow().getBoundingClientRect().right + 0.5,
  );
});

test('a running call titled by a long description still shows its command in the chat panel', () => {
  mountInChatPanel(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 300_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grid',
        title: 'Run the grid test suite with coverage turned off',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'pnpm test -- --run src/grid' },
      },
      ts: NOW - 290_000,
    },
  ]);
  const name = statusLine('Run the grid test suite with coverage turned off');
  const command = statusLine('pnpm test -- --run src/grid');

  expect(name.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(command.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(command.getBoundingClientRect().right).toBeLessThanOrEqual(
    within(workingRow()).getByRole('timer').getBoundingClientRect().left,
  );
});

test.each([
  { title: 'List files', preview: 'ls', longer: 'title' },
  { title: 'Run', preview: 'pnpm test', longer: 'command' },
])(
  'a running call whose $longer is the longer of two that fit in the chat panel shows both in full',
  ({ title, preview }) => {
    mountInChatPanel(echoThread({ status: 'running' }), [
      ...turnStartedAt(NOW - 300_000),
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'grid',
          title,
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: preview },
        },
        ts: NOW - 290_000,
      },
    ]);
    const name = statusLine(title);
    const command = statusLine(preview);
    const status = name.parentElement;
    if (status === null) throw new Error('Expected the title inside the status line');
    const outer = workingRow();
    const outerStyle = getComputedStyle(outer);
    const siblings = Array.from(outer.children).filter(
      (child) => child !== status && getComputedStyle(child).position !== 'absolute',
    );
    const room =
      outer.clientWidth -
      Number.parseFloat(outerStyle.paddingLeft) -
      Number.parseFloat(outerStyle.paddingRight) -
      siblings.length * Number.parseFloat(outerStyle.columnGap) -
      siblings.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0);
    const both =
      name.scrollWidth +
      Number.parseFloat(getComputedStyle(status).columnGap) +
      command.scrollWidth;

    expect(Math.max(name.scrollWidth, command.scrollWidth)).toBeGreaterThan(both / 2);
    expect(both).toBeLessThanOrEqual(room);
    expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    expect(command.scrollWidth).toBeLessThanOrEqual(command.clientWidth);
  },
);

function firstAndLastLetterLeft(element: HTMLElement): { first: number; last: number } {
  const text = element.firstChild;
  if (text === null || text.nodeType !== Node.TEXT_NODE) throw new Error('Expected plain text');
  const leftAt = (offset: number): number => {
    const range = document.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    return range.getBoundingClientRect().left;
  };
  return { first: leftAt(0), last: leftAt((text.textContent ?? '').length - 1) };
}

test('a tool call path reads left to right and is never auto-translated on a right-to-left page', () => {
  const root = document.documentElement;
  const pageDirection = root.dir;
  root.dir = 'rtl';
  onTestFinished(() => {
    root.dir = pageDirection;
  });
  const path = './antigravity-run/run-grid.sh';
  const bash = (toolCallId: string, status: 'completed' | 'in_progress', ts: number) =>
    ({
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'bash',
        kind: 'execute',
        status,
        rawInput: { command: path },
      },
      ts,
    }) satisfies ThreadEvent;
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 60_000),
    bash('done', 'completed', NOW - 50_000),
    bash('live', 'in_progress', NOW - 40_000),
  ]);

  const transcriptPreviews = screen.getAllByTestId('agent-thread-tool-preview');
  expect(transcriptPreviews.map((preview) => preview.textContent)).toEqual([path, path]);
  for (const preview of [...transcriptPreviews, statusLine(path)]) {
    const { first, last } = firstAndLastLetterLeft(preview);
    expect(first).toBeLessThan(last);
    expect(preview.translate).toBe(false);
  }
});

test('a short command sits right beside a long tool title on a right-to-left page', () => {
  const root = document.documentElement;
  const pageDirection = root.dir;
  root.dir = 'rtl';
  onTestFinished(() => {
    root.dir = pageDirection;
  });
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 60_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'lint',
        title: 'Check the grid script for style problems',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'pnpm lint' },
      },
      ts: NOW - 50_000,
    },
  ]);
  const glyphs = (element: HTMLElement): DOMRect => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  const name = glyphs(statusLine('Check the grid script for style problems'));
  const command = glyphs(statusLine('pnpm lint'));

  expect(command.right).toBeLessThanOrEqual(name.left);
  expect(name.left - command.right).toBeLessThanOrEqual(8);
});

test('a command the agent reports as its title is never auto-translated and reads as its own run of text', () => {
  const command = 'bash ./run-grid.sh';
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 60_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'write',
        title: 'mcp__open-knowledge__write',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'notes.md' },
        _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
      },
      ts: NOW - 50_000,
    },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grid',
        title: command,
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './run-grid.sh' },
      },
      ts: NOW - 40_000,
    },
  ]);

  expect(screen.queryAllByTestId('agent-thread-tool-preview')).toEqual([]);
  const titles = screen.getAllByText(command, { normalizer: (raw) => raw });
  expect(titles).toContain(statusLine(command));
  expect(titles).toHaveLength(2);
  for (const title of titles) {
    expect(title.translate).toBe(false);
    expect(getComputedStyle(title).unicodeBidi).toBe('isolate');
  }
  expect(screen.getByText(/^OpenKnowledge wrote/).translate).toBe(true);
});

test('a thinking line in the working row still follows page translation', () => {
  mountThread(echoThread({ status: 'running' }), turnStartedAt(NOW - 5_000));

  expect(activityText().translate).toBe(true);
});

function reply(text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts,
  };
}

function turnEndLines(): string[] {
  return screen.queryAllByTestId('agent-thread-turn-end').map((line) => line.textContent ?? '');
}

function follows(earlier: Node, later: Node): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

test('a turn that ends normally says how long it worked, between its reply and the next message', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 192_000),
    reply('The grid finished cleanly.', NOW - 1_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW },
    { kind: 'status', status: 'ready', ts: NOW },
    { kind: 'user_message', content: 'Now the small grid', ts: NOW + 1_000 },
    { kind: 'turn_started', ts: NOW + 2_000 },
  ]);

  const line = screen.getByTestId('agent-thread-turn-end');
  expect(line.textContent).toBe('Worked for 3m 12s');
  expect(follows(screen.getByText('The grid finished cleanly.'), line)).toBe(true);
  expect(follows(line, screen.getByText('Now the small grid'))).toBe(true);
});

test('a stopped turn says when it was stopped', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStartedAt(NOW - 5_000),
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
    { kind: 'status', status: 'ready', ts: NOW },
  ]);

  expect(turnEndLines()).toEqual(['Interrupted after 5s']);
});

test('a prompt that fails reads as failed under its failure notice, never stopped first', async () => {
  const info = echoThread({ status: 'running' });
  const events: ThreadEvent[] = [
    ...turnStartedAt(NOW - 2_000),
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
  ];
  mountThread(info, events);
  expect(screen.getByText('Run the grid').isConnected).toBe(true);
  expect(turnEndLines()).toEqual([]);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      {
        kind: 'status',
        status: 'error',
        failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
        ts: NOW + 50,
      },
    ],
  });

  expect(turnEndLines()).toEqual(['Failed after 2s']);
  expect(
    follows(screen.getByTestId('agent-thread-notice'), screen.getByTestId('agent-thread-turn-end')),
  ).toBe(true);
});

test('an agent that exits mid-turn leaves a failed turn', () => {
  mountThread(echoThread({ status: 'exited' }), [
    ...turnStartedAt(NOW - 42_000),
    { kind: 'status', status: 'exited', detail: 'agent exited', ts: NOW },
  ]);

  expect(turnEndLines()).toEqual(['Failed after 42s']);
});

const agentExit = (ts: number): ThreadEvent => ({
  kind: 'status',
  status: 'exited',
  detail: 'agent exited (3)',
  ts,
});

const connectionClosedPrompt = (ts: number): ThreadEvent => ({
  kind: 'status',
  status: 'error',
  detail: 'prompt failed: ACP connection closed',
  failure: { reason: 'prompt', agentMessage: 'ACP connection closed' },
  ts,
});

const crashedTurn = (startedAt: number): ThreadEvent[] => [
  ...turnStartedAt(startedAt),
  { kind: 'turn_ended', stopReason: 'cancelled', ts: startedAt + 2_000 },
  agentExit(startedAt + 2_000),
  connectionClosedPrompt(startedAt + 2_050),
];

test.for([
  {
    when: 'before',
    events: [
      ...turnStartedAt(NOW - 2_000),
      agentExit(NOW),
      { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
      connectionClosedPrompt(NOW + 50),
    ] satisfies ThreadEvent[],
  },
  { when: 'after', events: crashedTurn(NOW - 2_000) },
])(
  'an agent that dies mid-turn says it stopped unexpectedly, not that the message did not reach it (exit $when the turn ends)',
  ({ events }) => {
    mountThread(echoThread({ status: 'error' }), events);

    const notice = screen.getByTestId('agent-thread-notice');
    expect(notice.textContent).toContain('Echo stopped unexpectedly.');
    expect(notice.textContent).not.toContain("didn't reach");
    expect(turnEndLines()).toEqual(['Failed after 2s']);
    expect(follows(notice, screen.getByTestId('agent-thread-turn-end'))).toBe(true);
  },
);

test('a later prompt that fails while the agent stays up still says the message did not reach it', () => {
  mountThread(echoThread({ status: 'error' }), [
    ...crashedTurn(NOW - 10_000),
    { kind: 'status', status: 'ready', ts: NOW - 5_000 },
    { kind: 'user_message', content: 'Try again', ts: NOW - 3_001 },
    { kind: 'turn_started', ts: NOW - 3_000 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
    {
      kind: 'status',
      status: 'error',
      detail: 'prompt failed: the agent refused',
      failure: { reason: 'prompt', agentMessage: 'the agent refused' },
      ts: NOW + 50,
    },
  ]);

  const [crash, refusal] = screen.getAllByTestId('agent-thread-notice');
  expect(crash?.textContent).toContain('Echo stopped unexpectedly.');
  expect(refusal?.textContent).toContain("Your message didn't reach Echo.");
  expect(refusal?.textContent).not.toContain('stopped unexpectedly');
  expect(turnEndLines()).toEqual(['Failed after 2s', 'Failed after 3s']);
});

test('each ended turn has exactly one line and a running turn has none', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 60_000),
    reply('First pass done.', NOW - 51_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 50_000 },
    { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    { kind: 'user_message', content: 'Again, faster', ts: NOW - 40_001 },
    { kind: 'turn_started', ts: NOW - 40_000 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW - 30_000 },
    { kind: 'user_message', content: 'Use the small grid instead', ts: NOW - 20_001 },
    { kind: 'turn_started', ts: NOW - 20_000 },
  ]);

  expect(turnEndLines()).toEqual(['Worked for 10s', 'Interrupted after 10s']);
  expect(workingRow().textContent).toContain('Working for 20s');
});

const finishedTurns: ThreadEvent[] = [
  { kind: 'status', status: 'ready', ts: 1 },
  { kind: 'user_message', content: 'Run the grid', ts: 2 },
  { kind: 'turn_started', ts: 1_000 },
  reply('Grid done.', 190_000),
  { kind: 'turn_ended', stopReason: 'end_turn', ts: 193_000 },
  { kind: 'status', status: 'ready', ts: 193_000 },
  { kind: 'user_message', content: 'Run it again', ts: 200_000 },
  { kind: 'turn_started', ts: 201_000 },
  { kind: 'turn_ended', stopReason: 'cancelled', ts: 208_000 },
  { kind: 'status', status: 'ready', ts: 208_000 },
];

test('an archived chat shows how long each of its turns took', () => {
  mountThread(
    echoThread({ archived: true, status: 'exited', lastSeq: finishedTurns.length - 1 }),
    finishedTurns,
  );

  expect(turnEndLines()).toEqual(['Worked for 3m 12s', 'Interrupted after 7s']);
});

test('a live chat reloaded shows how long each of its turns took', () => {
  mountThread(echoThread({ status: 'ready', lastSeq: finishedTurns.length - 1 }), finishedTurns);

  expect(turnEndLines()).toEqual(['Worked for 3m 12s', 'Interrupted after 7s']);
});

test('a turn of more than an hour counts its hours', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStartedAt(NOW - 3_725_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW },
    { kind: 'status', status: 'ready', ts: NOW },
  ]);

  expect(turnEndLines()).toEqual(['Worked for 1h 2m 5s']);
});

test('editing and resending a failed prompt takes its line away and keeps the earlier one', async () => {
  mountThread(echoThread({ status: 'error' }), [
    ...turnStartedAt(NOW - 60_000),
    reply('First pass done.', NOW - 51_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 50_000 },
    { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    { kind: 'user_message', content: 'Give me a haiku', ts: NOW - 3_001 },
    { kind: 'turn_started', ts: NOW - 3_000 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: NOW,
    },
  ]);
  expect(turnEndLines()).toEqual(['Worked for 10s', 'Failed after 3s']);

  const transcript = screen.getByTestId('agent-thread-transcript');
  expect(within(transcript).getByText('Give me a haiku').isConnected).toBe(true);

  await act(async () => screen.getByTestId('agent-thread-restore').click());

  expect(within(transcript).queryByText('Give me a haiku')).toBeNull();
  expect(turnEndLines()).toEqual(['Worked for 10s']);
});

test('editing a prompt the agent refused mid-turn and then failed keeps the line of the turn it was sent into', async () => {
  const runningTurn = turnStartedAt(NOW - 60_000);
  mountThread(echoThread({ status: 'error' }), [
    ...runningTurn,
    { kind: 'user_message', content: 'Give me a haiku', ts: NOW - 55_000 },
    reply('First pass done.', NOW - 51_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 50_000 },
    { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    {
      kind: 'user_message',
      content: 'Give me a haiku',
      resendOfSeq: runningTurn.length,
      ts: NOW - 3_001,
    },
    { kind: 'turn_started', ts: NOW - 3_000 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: NOW,
    },
  ]);
  expect(turnEndLines()).toEqual(['Worked for 10s', 'Failed after 3s']);

  await act(async () => screen.getByTestId('agent-thread-restore').click());

  const transcript = screen.getByTestId('agent-thread-transcript');
  expect(within(transcript).queryByText('Give me a haiku')).toBeNull();
  expect(turnEndLines()).toEqual(['Worked for 10s']);
});

test('editing a prompt whose failure came after a handed-back steer takes only its own line, keeping the turn after it', async () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStartedAt(NOW - 60_000),
    reply('Starting', NOW - 59_000),
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW - 57_000 },
    { kind: 'user_message', content: 'LATE addition', ts: NOW - 56_999 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: NOW - 56_998,
    },
    { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    { kind: 'user_message', content: 'Try once more', ts: NOW - 20_001 },
    { kind: 'turn_started', ts: NOW - 20_000 },
    reply('Done.', NOW - 11_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 10_000 },
    { kind: 'status', status: 'ready', ts: NOW - 10_000 },
  ]);
  expect(turnEndLines()).toEqual(['Failed after 3s', 'Worked for 10s']);

  await act(async () => screen.getByTestId('agent-thread-restore').click());

  expect(turnEndLines()).toEqual(['Worked for 10s']);
});

const signInDemanded = (ts: number): ThreadEvent[] => [
  { kind: 'turn_ended', stopReason: 'cancelled', ts },
  {
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', authMethods: [{ id: 'device', name: 'Device code' }] },
    ts,
  },
];

const signedInAndResent = (ts: number): ThreadEvent[] => [
  { kind: 'status', status: 'ready', ts },
  { kind: 'user_message', content: 'Run the grid', resendOfSeq: 0, ts: ts + 1 },
];

test('a prompt resent after signing in shows only the turn that ran, not the interrupted one', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStartedAt(NOW - 20_000),
    ...signInDemanded(NOW - 20_000),
    ...signedInAndResent(NOW - 15_000),
    { kind: 'turn_started', ts: NOW - 12_000 },
    reply('The grid finished cleanly.', NOW - 1_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW },
    { kind: 'status', status: 'ready', ts: NOW },
  ]);

  expect(turnEndLines()).toEqual(['Worked for 12s']);
  const line = screen.getByTestId('agent-thread-turn-end');
  expect(follows(screen.getByText('The grid finished cleanly.'), line)).toBe(true);
  expect(screen.getByTestId('agent-thread-transcript').textContent).not.toContain('Failed after');
});

test('a prompt interrupted by two sign-ins before it runs still shows one line', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStartedAt(NOW - 30_000),
    ...signInDemanded(NOW - 30_000),
    ...signedInAndResent(NOW - 25_000),
    { kind: 'turn_started', ts: NOW - 24_000 },
    ...signInDemanded(NOW - 24_000),
    ...signedInAndResent(NOW - 15_000),
    { kind: 'turn_started', ts: NOW - 12_000 },
    reply('The grid finished cleanly.', NOW - 1_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW },
    { kind: 'status', status: 'ready', ts: NOW },
  ]);

  expect(turnEndLines()).toEqual(['Worked for 12s']);
});

test('a chat whose sign-in was never completed keeps the turn failed, below the sign-in notice', () => {
  const events = [...turnStartedAt(NOW - 2_000), ...signInDemanded(NOW)];
  mountThread(echoThread({ archived: true, status: 'exited', lastSeq: events.length - 1 }), events);

  expect(turnEndLines()).toEqual(['Failed after 2s']);
  const notice = screen.getByTestId('agent-thread-notice');
  expect(notice.checkVisibility()).toBe(true);
  expect(follows(notice, screen.getByTestId('agent-thread-turn-end'))).toBe(true);
});

function completedRead(toolCallId: string, path: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: `Read ${path}`,
      kind: 'read',
      status: 'completed',
      locations: [{ path }],
    },
    ts,
  };
}

test('reads on either side of a turn line never fold into one row across it', () => {
  const runningTurn = turnStartedAt(NOW - 60_000);
  mountThread(echoThread({ status: 'running' }), [
    ...runningTurn,
    { kind: 'user_message', content: 'Give me a haiku', ts: NOW - 55_000 },
    completedRead('r0', 'src/file-0.ts', NOW - 54_000),
    completedRead('r1', 'src/file-1.ts', NOW - 53_000),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 50_000 },
    { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    {
      kind: 'user_message',
      content: 'Give me a haiku',
      resendOfSeq: runningTurn.length,
      ts: NOW - 3_001,
    },
    { kind: 'turn_started', ts: NOW - 3_000 },
    completedRead('r2', 'src/file-2.ts', NOW - 2_000),
  ]);

  expect(screen.queryByTestId('agent-thread-tool-group')).toBeNull();
  const calls = screen.getAllByTestId('agent-thread-tool-call');
  expect(calls.map((call) => call.textContent?.includes('file-2.ts'))).toEqual([
    false,
    false,
    true,
  ]);
  const line = screen.getByTestId('agent-thread-turn-end');
  expect(line.textContent).toBe('Worked for 10s');
  expect(follows(calls[1] as HTMLElement, line)).toBe(true);
  expect(follows(line, calls[2] as HTMLElement)).toBe(true);
});

function sessionUpdate(ts: number, update: Record<string, unknown>): ThreadEvent {
  return { kind: 'session_update', update: update as never, ts };
}

test('thinking reads Thinking while the agent thinks and says how long it took once the agent moves on', async () => {
  const thought = sessionUpdate(NOW - 20_000, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Checking the grid script first.' },
  });
  const info = echoThread({ status: 'running' });
  const events = [...turnStartedAt(NOW - 21_000), thought];
  mountThread(info, events);
  const toggle = screen.getByTestId('agent-thread-thought-toggle');
  expect(toggle.textContent).toContain('Thinking');
  expect(toggle.textContent).not.toContain('Thought for');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      sessionUpdate(NOW - 8_000, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Running it now.' },
      }),
    ],
  });

  expect(screen.getByTestId('agent-thread-thought-toggle').textContent).toContain(
    'Thought for 12s',
  );
});

test('a thought after an approved tool call says how long that thought took', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStartedAt(NOW - 40_000),
    sessionUpdate(NOW - 39_000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'grid',
      title: 'bash',
      kind: 'execute',
      status: 'pending',
    }),
    {
      kind: 'permission_request',
      requestId: 'approve-grid',
      toolCall: { toolCallId: 'grid' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: NOW - 38_000,
    },
    {
      kind: 'permission_resolved',
      requestId: 'approve-grid',
      optionId: 'allow',
      auto: false,
      ts: NOW - 30_000,
    },
    sessionUpdate(NOW - 29_000, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'grid',
      status: 'completed',
    }),
    sessionUpdate(NOW - 20_000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Checking the output.' },
    }),
    sessionUpdate(NOW - 13_000, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'All green.' },
    }),
  ]);

  expect(screen.getByTestId('agent-thread-thought-toggle').textContent).toContain('Thought for 7s');
});

test('a finished tool call says how long it took, a running one does not', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStartedAt(NOW - 30_000),
    runningCommand('grid', 'bash ./scripts/run-grid.sh', NOW - 29_000),
    runningCommand('lint', 'pnpm lint', NOW - 3_000),
    sessionUpdate(NOW - 2_660, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'lint',
      status: 'completed',
    }),
  ];
  mountThread(info, events);
  expect(
    screen.getAllByTestId('agent-thread-tool-duration').map((node) => node.textContent),
  ).toEqual(['340ms']);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      sessionUpdate(NOW - 1_000, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'grid',
        status: 'failed',
      }),
    ],
  });

  expect(
    screen.getAllByTestId('agent-thread-tool-duration').map((node) => node.textContent),
  ).toEqual(['28s', '340ms']);
});
